import {
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { OrderStatusEnum, PaymentStatusEnum } from '@prisma/client';
import { CacheKeys } from '../../common/redis/cache-keys';
import { parseProviderScan } from '../admin/shipping/tracking-events.util';
import {
  buildCancellationPendingMessage,
  buildCancellationStartedMessage,
  buildInstantCancelledMessage,
  buildOutForDeliveryMessage,
  computeNextCourierCancelRetry,
  CourierCancelOutcome,
  hasCourierBooking,
  hasCourierCollected,
  hasDeliveredScan,
  hasOutForDeliveryScan,
  hasRtoDeliveredScan,
  isPaidOnline,
  isStockDeductedForOrder,
  restoreOrderStockOnce,
  TrackingEventLike,
} from './order-cancellation.util';

export interface CancellationDeps {
  prisma: any;
  logger: Logger;
  redis?: any;
  shippingService?: any;
  paymentsService?: any;
  notificationsService?: any;
  stockAlertService?: any;
  trackingEventsService?: any;
  kickCoinsService?: any;
  couponsService?: any;
}

export interface ExecuteCancellationParams {
  order: any;
  actor: 'CUSTOMER' | 'ADMIN';
  adminId?: string;
  userId?: string;
  reasonLabel: string;
  reasonCode?: string | null;
  reasonOther?: string | null;
  restockItems?: boolean;
  isRetry?: boolean;
}

export interface RefundOutcome {
  required: boolean;
  initiated: boolean;
  deferredUntilRto?: boolean;
  status:
    | 'NOT_REQUIRED'
    | 'DEFERRED_UNTIL_RTO'
    | 'ALREADY_REFUNDED'
    | 'INITIATED'
    | 'FAILED'
    | 'UNAVAILABLE';
  amount: number | null;
  message: string;
  providerRefundId?: string | null;
}

export interface ExecuteCancellationResult {
  success: boolean;
  message: string;
  orderId: string;
  status: OrderStatusEnum;
  cancellationState: string;
  pending?: boolean;
  cancellationStarted?: boolean;
  closedDelivered?: boolean;
  alreadyCancelled?: boolean;
  cancelReason: string;
  cancelReasonCode?: string | null;
  cancelReasonOther?: string | null;
  stockRestored?: boolean;
  shipmentCancellation: {
    attempted: boolean;
    success: boolean;
    outcome: string;
    message: string;
  };
  refund: RefundOutcome;
  data?: any;
}

async function invalidateTrackingCache(deps: CancellationDeps, orderId: string) {
  try {
    await Promise.resolve(deps.redis?.del?.(CacheKeys.orderTracking(orderId)));
  } catch {
    // Non-fatal cache invalidation
  }
}

async function loadTrackingEvents(
  deps: CancellationDeps,
  orderId: string,
): Promise<TrackingEventLike[]> {
  if (typeof deps.prisma?.orderTrackingEvent?.findMany !== 'function') {
    return [];
  }
  return deps.prisma.orderTrackingEvent.findMany({
    where: { orderId },
    orderBy: [{ eventAt: 'asc' }, { createdAt: 'asc' }],
    select: { rawStatus: true, stage: true, description: true },
  });
}

/**
 * Checks live courier scans right before cancelling so a parcel that was just
 * picked up, went out for delivery, or was delivered is never falsely cancelled.
 */
async function probeLiveTrackingEvents(
  deps: CancellationDeps,
  order: any,
): Promise<{
  events: TrackingEventLike[];
  liveCheckFailed: boolean;
  liveError?: string;
}> {
  const existingEvents = await loadTrackingEvents(deps, order.id);
  if (!order.trackingNumber || !deps.shippingService) {
    return { events: existingEvents, liveCheckFailed: false };
  }

  let provider: any;
  try {
    provider = deps.shippingService.getProviderForShipment(order);
  } catch {
    return { events: existingEvents, liveCheckFailed: false };
  }

  if (typeof provider?.getShipmentTrackingByAwb !== 'function') {
    return { events: existingEvents, liveCheckFailed: false };
  }

  try {
    const tracking = await provider.getShipmentTrackingByAwb(order.trackingNumber);
    const liveEvents: TrackingEventLike[] = (tracking?.activities || [])
      .map((a: any) => parseProviderScan(a))
      .filter(Boolean);

    if (tracking?.currentStatus && !liveEvents.some((e) => e.rawStatus === tracking.currentStatus)) {
      liveEvents.push({
        rawStatus: String(tracking.currentStatus),
        stage: String(tracking.currentStatus).toUpperCase().replace(/\s+/g, '_'),
        description: null,
      });
    }

    if (deps.trackingEventsService && liveEvents.length > 0) {
      const withDates = liveEvents.filter((e: any) => e.eventAt);
      if (withDates.length > 0) {
        await deps.trackingEventsService
          .recordEvents(order.id, withDates, {
            source: 'POLL',
            awb: order.trackingNumber,
            shipmentId: order.shiprocketShipmentId,
          })
          .catch(() => {});
      }
    }

    return {
      events: [...existingEvents, ...liveEvents],
      liveCheckFailed: false,
    };
  } catch (err: any) {
    return {
      events: existingEvents,
      liveCheckFailed: true,
      liveError: err?.message || String(err),
    };
  }
}

async function initiateRefundOnceForCancelledOrder(
  deps: CancellationDeps,
  order: any,
  params: { reason: string; actorType: 'CUSTOMER' | 'ADMIN'; adminId?: string },
): Promise<RefundOutcome> {
  if (!isPaidOnline(order) || order.paymentStatus === PaymentStatusEnum.REFUNDED) {
    if (order.paymentStatus === PaymentStatusEnum.REFUNDED) {
      return {
        required: true,
        initiated: false,
        status: 'ALREADY_REFUNDED',
        amount: order.grandTotal ?? null,
        message: 'Payment has already been refunded.',
      };
    }
    return {
      required: false,
      initiated: false,
      status: 'NOT_REQUIRED',
      amount: null,
      message: 'No online payment captured — no refund required.',
    };
  }

  if (order.paymentStatus === PaymentStatusEnum.REFUND_INITIATED) {
    return {
      required: true,
      initiated: false,
      status: 'ALREADY_REFUNDED',
      amount: order.grandTotal ?? null,
      message: 'A refund is already in progress for this order.',
    };
  }

  if (typeof deps.prisma?.refundAudit?.findFirst === 'function') {
    const existingRefund = await deps.prisma.refundAudit.findFirst({
      where: {
        orderId: order.id,
        status: { in: ['REFUND_INITIATED', 'REFUNDED', 'COD_REFUNDED'] },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (existingRefund) {
      return {
        required: true,
        initiated: false,
        status: 'ALREADY_REFUNDED',
        amount: existingRefund.amount,
        message: `A refund is already recorded for this order (status=${existingRefund.status}).`,
        providerRefundId: existingRefund.providerRefundId || null,
      };
    }
  }

  if (!deps.paymentsService) {
    deps.logger.warn(
      `PaymentsService unavailable; refund for cancelled order ${order.orderNumber} must be processed manually.`,
    );
    return {
      required: true,
      initiated: false,
      status: 'UNAVAILABLE',
      amount: order.grandTotal ?? null,
      message:
        'Order cancelled, but the payment service is unavailable. Our team will process the refund shortly.',
    };
  }

  try {
    const result = await deps.paymentsService.initiateRefundForOrder({
      orderId: order.id,
      reason: params.reason,
      actorType: params.actorType,
      adminId: params.adminId,
    });
    return {
      required: true,
      initiated: Boolean(result.refundInitiated),
      status: result.refundInitiated ? 'INITIATED' : 'FAILED',
      amount: result.amount ?? order.grandTotal ?? null,
      message: result.message,
      providerRefundId: result.providerRefundId ?? null,
    };
  } catch (err: any) {
    const message = err?.message || String(err);
    deps.logger.error(
      `Refund initiation failed for cancelled order ${order.orderNumber}: ${message}`,
    );
    return {
      required: true,
      initiated: false,
      status: 'FAILED',
      amount: order.grandTotal ?? null,
      message:
        'Order cancelled, but the automatic refund could not be started yet. Our team will retry it shortly.',
    };
  }
}

/**
 * Transitions a pre-collection order to CANCELLED, restores stock ONCE (variant
 * OR product only), sends notification, and initiates online refund ONCE.
 */
async function finalizeInstantCancellation(
  deps: CancellationDeps,
  order: any,
  params: ExecuteCancellationParams,
  shipmentCancellation: ExecuteCancellationResult['shipmentCancellation'],
): Promise<ExecuteCancellationResult> {
  const now = new Date();
  const oldStatus = order.orderStatus;
  const shouldRestock =
    params.restockItems !== false && isStockDeductedForOrder(order);

  const txResult = await deps.prisma.$transaction(async (tx: any) => {
    const claim = await tx.order.updateMany({
      where: {
        id: order.id,
        ...(params.userId ? { userId: params.userId } : {}),
        orderStatus: {
          notIn: [
            OrderStatusEnum.DELIVERED,
            OrderStatusEnum.CANCELLED,
            OrderStatusEnum.RETURNED,
            OrderStatusEnum.RTO_DELIVERED,
          ],
        },
      },
      data: {
        orderStatus: OrderStatusEnum.CANCELLED,
        cancellationState: 'CANCELLED',
        cancelledAt: now,
        cancellationRequestedAt: order.cancellationRequestedAt || now,
        cancellationActor: order.cancellationActor || params.actor,
        cancellationRestock: params.restockItems !== false,
        cancelReason: params.reasonLabel,
        cancelReasonCode: params.reasonCode ?? order.cancelReasonCode ?? null,
        cancelReasonOther: params.reasonOther ?? order.cancelReasonOther ?? null,
        courierCancelStatus: shipmentCancellation.attempted
          ? 'CANCELLED'
          : 'NOT_REQUIRED',
        courierCancelError: null,
        courierCancelNextRetryAt: null,
      },
    });

    if (claim.count === 0) {
      return { claimed: false, stockRestored: false, stockEvents: [], updatedOrder: null };
    }

    const stockRes = shouldRestock
      ? await restoreOrderStockOnce(tx, order.id, order.items || [], {
          now,
          restock: true,
        })
      : { restored: false, events: [] };

    if (deps.couponsService) {
      await deps.couponsService.releaseRedemptionForOrder(
        tx,
        order.id,
        params.reasonLabel,
        now,
      );
    }

    if (deps.kickCoinsService) {
      await deps.kickCoinsService.handleOrderCancelledOrRto(tx, {
        orderId: order.id,
        userId: order.userId,
        reason: params.reasonLabel,
        isCustomerCancelled: params.actor === 'CUSTOMER',
        now,
      });
    }

    const updatedOrder =
      typeof tx.order.findUnique === 'function'
        ? await tx.order.findUnique({
            where: { id: order.id },
            include: {
              items: true,
              user: { select: { id: true, name: true, email: true } },
            },
          })
        : null;

    return {
      claimed: true,
      stockRestored: stockRes.restored,
      stockEvents: stockRes.events,
      updatedOrder,
    };
  });

  if (!txResult.claimed) {
    throw new ConflictException(
      'This order was already cancelled or its status changed. Please refresh and try again.',
    );
  }

  for (const evt of txResult.stockEvents) {
    deps.stockAlertService?.evaluateStockChange?.(evt)?.catch?.(() => {});
  }

  deps.notificationsService?.notifyOrderStatusChange?.({
    orderId: order.id,
    orderNumber: order.orderNumber,
    userId: order.userId,
    oldStatus,
    newStatus: 'CANCELLED',
  });

  const refundReason = params.reasonOther
    ? `${params.reasonLabel} — ${params.reasonOther}`
    : params.reasonLabel;

  const refund = await initiateRefundOnceForCancelledOrder(deps, order, {
    reason: refundReason,
    actorType: params.actor,
    adminId: params.adminId,
  });

  await invalidateTrackingCache(deps, order.id);

  const message =
    refund.required && refund.status === 'FAILED'
      ? 'Order cancelled. Your automatic refund could not be started yet and will be retried by our team.'
      : buildInstantCancelledMessage(order);

  return {
    success: true,
    message,
    orderId: order.id,
    status: OrderStatusEnum.CANCELLED,
    cancellationState: 'CANCELLED',
    cancelReason: params.reasonLabel,
    cancelReasonCode: params.reasonCode ?? null,
    cancelReasonOther: params.reasonOther ?? null,
    stockRestored: txResult.stockRestored,
    shipmentCancellation,
    refund,
    data: txResult.updatedOrder ?? { id: order.id, orderStatus: OrderStatusEnum.CANCELLED },
  };
}

/**
 * Transitions an in-transit order (or admin OFD order) to CANCELLATION_STARTED,
 * attempts courier recall when supported, and NEVER refunds or restores stock
 * until RTO_DELIVERED.
 */
async function startInTransitCancellation(
  deps: CancellationDeps,
  order: any,
  params: ExecuteCancellationParams,
  detectedStatus?: OrderStatusEnum,
): Promise<ExecuteCancellationResult> {
  const now = new Date();
  const targetStatus =
    detectedStatus &&
    (detectedStatus === OrderStatusEnum.OUT_FOR_DELIVERY ||
      detectedStatus === OrderStatusEnum.SHIPPED)
      ? detectedStatus
      : order.orderStatus;

  const reasonText = params.reasonOther
    ? `${params.reasonLabel} — ${params.reasonOther}`
    : params.reasonLabel;

  // Claim CANCELLATION_STARTED atomically (safe for double click / concurrent admin + customer).
  const claim = await deps.prisma.order.updateMany({
    where: {
      id: order.id,
      ...(params.userId ? { userId: params.userId } : {}),
      orderStatus: {
        notIn: [
          OrderStatusEnum.DELIVERED,
          OrderStatusEnum.CANCELLED,
          OrderStatusEnum.RETURNED,
          OrderStatusEnum.RTO_DELIVERED,
        ],
      },
      OR: [
        { cancellationState: null },
        { cancellationState: 'CLOSED_DELIVERED' },
        { cancellationState: 'PENDING_COURIER_CANCEL' },
        ...(params.isRetry ? [{ cancellationState: 'CANCELLATION_STARTED' }] : []),
      ],
    },
    data: {
      orderStatus: targetStatus,
      cancellationState: 'CANCELLATION_STARTED',
      cancellationRequestedAt: order.cancellationRequestedAt || now,
      cancellationActor: order.cancellationActor || params.actor,
      cancellationRestock: params.restockItems !== false,
      cancelReason: params.reasonLabel,
      cancelReasonCode: params.reasonCode ?? order.cancelReasonCode ?? null,
      cancelReasonOther: params.reasonOther ?? order.cancelReasonOther ?? null,
      rtoReason: reasonText,
      courierCancelStatus: 'PENDING',
    },
  });

  if (claim.count === 0 && !params.isRetry) {
    const fresh = await deps.prisma.order.findUnique({ where: { id: order.id } });
    if (fresh?.cancellationState === 'CANCELLATION_STARTED') {
      const msg = buildCancellationStartedMessage(fresh);
      return {
        success: true,
        message: msg,
        orderId: fresh.id,
        status: fresh.orderStatus,
        cancellationState: 'CANCELLATION_STARTED',
        cancellationStarted: true,
        cancelReason: fresh.cancelReason || params.reasonLabel,
        cancelReasonCode: fresh.cancelReasonCode ?? params.reasonCode ?? null,
        cancelReasonOther: fresh.cancelReasonOther ?? params.reasonOther ?? null,
        stockRestored: false,
        shipmentCancellation: {
          attempted: false,
          success: true,
          outcome: fresh.courierCancelStatus || 'RTO_REQUESTED',
          message: 'Cancellation has already been started for this order.',
        },
        refund: {
          required: isPaidOnline(fresh),
          initiated: false,
          deferredUntilRto: true,
          status: isPaidOnline(fresh) ? 'DEFERRED_UNTIL_RTO' : 'NOT_REQUIRED',
          amount: isPaidOnline(fresh) ? fresh.grandTotal : null,
          message: msg,
        },
        data: fresh,
      };
    }
    throw new ConflictException(
      'This order can no longer be cancelled because its status changed. Please refresh and try again.',
    );
  }

  let shipmentCancellation: ExecuteCancellationResult['shipmentCancellation'] = {
    attempted: false,
    success: true,
    outcome: 'NOT_REQUIRED',
    message: 'No courier shipment exists for this order.',
  };

  let nextCourierStatus = 'RTO_REQUESTED';
  let nextCourierError: string | null = null;
  let nextRetryAt: Date | null = null;
  const attempts = Number(order.courierCancelAttempts ?? 0) + 1;

  if (hasCourierBooking(order) && deps.shippingService) {
    try {
      const res = await deps.shippingService.cancelShipmentForOrder(order.id, {
        collected: true,
      });
      const outcome: CourierCancelOutcome =
        res.cancelOutcome || (res.success ? 'RTO_REQUESTED' : 'FAILED');

      shipmentCancellation = {
        attempted: true,
        success: Boolean(res.success),
        outcome,
        message: res.message,
      };

      if (outcome === 'DELIVERED') {
        await deps.prisma.order.updateMany({
          where: { id: order.id, orderStatus: { not: OrderStatusEnum.DELIVERED } },
          data: {
            orderStatus: OrderStatusEnum.DELIVERED,
            cancellationState: 'CLOSED_DELIVERED',
            deliveryDate: order.deliveryDate || now,
            courierCancelStatus: null,
            courierCancelError: null,
            courierCancelNextRetryAt: null,
          },
        });
        await invalidateTrackingCache(deps, order.id);
        return {
          success: false,
          closedDelivered: true,
          message:
            'This order was delivered before the courier could return it. Your cancellation was closed — you can request a return within the return window.',
          orderId: order.id,
          status: OrderStatusEnum.DELIVERED,
          cancellationState: 'CLOSED_DELIVERED',
          cancelReason: params.reasonLabel,
          cancelReasonCode: params.reasonCode ?? null,
          cancelReasonOther: params.reasonOther ?? null,
          stockRestored: false,
          shipmentCancellation,
          refund: {
            required: false,
            initiated: false,
            status: 'NOT_REQUIRED',
            amount: null,
            message: 'Order delivered — request a return within the return window.',
          },
        };
      } else if (outcome === 'OUT_FOR_DELIVERY' && params.actor === 'CUSTOMER') {
        await deps.prisma.order.updateMany({
          where: { id: order.id },
          data: {
            orderStatus: OrderStatusEnum.OUT_FOR_DELIVERY,
            cancellationState: null,
            cancellationRequestedAt: null,
            cancellationActor: null,
            courierCancelStatus: null,
            courierCancelError: null,
            courierCancelNextRetryAt: null,
          },
        });
        await invalidateTrackingCache(deps, order.id);
        throw new ConflictException(buildOutForDeliveryMessage(order));
      } else if (outcome === 'RTO_REQUESTED' || outcome === 'CANCELLED') {
        nextCourierStatus = 'RTO_REQUESTED';
        nextCourierError = null;
        nextRetryAt = null;
      } else if (outcome === 'MANUAL_REQUIRED' || outcome === 'UNSUPPORTED' || outcome === 'OUT_FOR_DELIVERY') {
        nextCourierStatus = 'MANUAL_REQUIRED';
        nextCourierError = res.message;
        nextRetryAt = null;
      } else {
        nextCourierStatus = 'FAILED';
        nextCourierError = res.message;
        nextRetryAt = computeNextCourierCancelRetry(attempts, now);
      }
    } catch (err: any) {
      if (err instanceof ConflictException) throw err;
      nextCourierStatus = 'FAILED';
      nextCourierError = err?.message || String(err);
      nextRetryAt = computeNextCourierCancelRetry(attempts, now);
      shipmentCancellation = {
        attempted: true,
        success: false,
        outcome: 'TRANSIENT_ERROR',
        message: nextCourierError || 'Could not reach courier to request return.',
      };
    }
  } else if (hasCourierBooking(order)) {
    nextCourierStatus = 'MANUAL_REQUIRED';
    nextCourierError = 'Shipping service unavailable; recall parcel in courier portal.';
    shipmentCancellation = {
      attempted: true,
      success: false,
      outcome: 'MANUAL_REQUIRED',
      message: nextCourierError,
    };
  }

  await deps.prisma.order.update({
    where: { id: order.id },
    data: {
      courierCancelStatus: nextCourierStatus,
      courierCancelAttempts: attempts,
      courierCancelError: nextCourierError,
      courierCancelNextRetryAt: nextRetryAt,
      ...(nextCourierStatus === 'RTO_REQUESTED' && !order.rtoInitiatedAt
        ? { rtoInitiatedAt: now }
        : {}),
    },
  });

  if (deps.trackingEventsService) {
    await deps.trackingEventsService
      .recordEvents(
        order.id,
        [
          {
            rawStatus: 'CANCELLATION_STARTED',
            stage: 'RTO_INITIATED',
            description: buildCancellationStartedMessage(order),
            location: null,
            eventAt: now,
          },
        ],
        {
          source: params.actor,
          awb: order.trackingNumber,
          shipmentId: order.shiprocketShipmentId,
        },
      )
      .catch(() => {});
  }

  await invalidateTrackingCache(deps, order.id);

  const message = buildCancellationStartedMessage(order);
  const paidOnline = isPaidOnline(order);

  return {
    success: true,
    message,
    orderId: order.id,
    status: targetStatus,
    cancellationState: 'CANCELLATION_STARTED',
    cancellationStarted: true,
    cancelReason: params.reasonLabel,
    cancelReasonCode: params.reasonCode ?? null,
    cancelReasonOther: params.reasonOther ?? null,
    stockRestored: false,
    shipmentCancellation,
    refund: {
      required: paidOnline,
      initiated: false,
      deferredUntilRto: true,
      status: paidOnline ? 'DEFERRED_UNTIL_RTO' : 'NOT_REQUIRED',
      amount: paidOnline ? order.grandTotal : null,
      message,
    },
  };
}

/**
 * Shared cancellation engine for:
 *  - Customer cancel (`PATCH /orders/:id/cancel`)
 *  - Admin cancel (`POST /admin/orders/:id/cancel`)
 *  - Manual admin status change to CANCELLED (`PATCH /admin/orders/:id/status`)
 *  - Automatic & manual courier-cancel retry
 */
export async function executeOrderCancellation(
  deps: CancellationDeps,
  params: ExecuteCancellationParams,
): Promise<ExecuteCancellationResult> {
  const { order, actor } = params;

  if (!order) {
    throw new BadRequestException('Order is required');
  }

  if (order.orderStatus === OrderStatusEnum.CANCELLED) {
    throw new ConflictException('Order is already cancelled.');
  }

  if (order.orderStatus === OrderStatusEnum.DELIVERED) {
    throw new ConflictException(
      actor === 'CUSTOMER'
        ? 'This order has been delivered. You can request a return instead within the return window.'
        : 'Cannot cancel an order after it has been delivered. Use the Returns flow instead.',
    );
  }

  if (
    order.orderStatus === OrderStatusEnum.RETURNED ||
    order.orderStatus === OrderStatusEnum.RETURN_INITIATED
  ) {
    throw new ConflictException(
      'This order is in the returns process and cannot be cancelled.',
    );
  }

  if (order.orderStatus === OrderStatusEnum.RTO_DELIVERED) {
    throw new ConflictException(
      'This parcel has already returned to origin (RTO delivered).',
    );
  }

  if (
    actor === 'CUSTOMER' &&
    !params.isRetry &&
    (order.cancellationState === 'PENDING_COURIER_CANCEL' ||
      order.cancellationState === 'CANCELLATION_STARTED')
  ) {
    throw new ConflictException(
      order.cancellationState === 'PENDING_COURIER_CANCEL'
        ? buildCancellationPendingMessage(order)
        : buildCancellationStartedMessage(order),
    );
  }

  // Probe live courier scans before deciding stage so concurrent pickup / OFD / delivery is caught.
  const { events, liveCheckFailed, liveError } = await probeLiveTrackingEvents(
    deps,
    order,
  );

  // If the parcel was ALREADY delivered according to courier scans -> close cancellation, offer return!
  if (hasDeliveredScan(order, events)) {
    await deps.prisma.order.updateMany({
      where: { id: order.id, orderStatus: { not: OrderStatusEnum.DELIVERED } },
      data: {
        orderStatus: OrderStatusEnum.DELIVERED,
        deliveryDate: order.deliveryDate || new Date(),
        ...(order.cancellationState === 'CANCELLATION_STARTED' ||
        order.cancellationState === 'PENDING_COURIER_CANCEL'
          ? {
              cancellationState: 'CLOSED_DELIVERED',
              courierCancelStatus: null,
              courierCancelError: null,
              courierCancelNextRetryAt: null,
            }
          : {}),
      },
    });
    await invalidateTrackingCache(deps, order.id);
    throw new ConflictException(
      actor === 'CUSTOMER'
        ? 'This order has been delivered. You can request a return instead within the return window.'
        : 'Cannot cancel — courier reports this order as delivered.',
    );
  }

  // If RTO_DELIVERED scan arrived right as cancel ran, handle cleanly without double-refund/restock.
  if (hasRtoDeliveredScan(order, events)) {
    throw new ConflictException(
      'This parcel has already returned to our warehouse (RTO delivered).',
    );
  }

  // OUT_FOR_DELIVERY: Customer blocked; Admin starts recall/RTO wait (no refund/restock yet).
  if (hasOutForDeliveryScan(order, events)) {
    if (actor === 'CUSTOMER') {
      if (order.orderStatus !== OrderStatusEnum.OUT_FOR_DELIVERY) {
        await deps.prisma.order.updateMany({
          where: { id: order.id },
          data: {
            orderStatus: OrderStatusEnum.OUT_FOR_DELIVERY,
            ...(order.cancellationState === 'PENDING_COURIER_CANCEL'
              ? {
                  cancellationState: null,
                  cancellationRequestedAt: null,
                  courierCancelStatus: null,
                  courierCancelError: null,
                  courierCancelNextRetryAt: null,
                }
              : {}),
          },
        });
        await invalidateTrackingCache(deps, order.id);
      }
      throw new ConflictException(buildOutForDeliveryMessage(order));
    }
    return startInTransitCancellation(
      deps,
      order,
      params,
      OrderStatusEnum.OUT_FOR_DELIVERY,
    );
  }

  // SHIPPED / collected (not OFD, not delivered): start cancellation, NO refund/restock until RTO_DELIVERED.
  if (
    order.orderStatus === OrderStatusEnum.SHIPPED ||
    order.orderStatus === OrderStatusEnum.RTO_INITIATED ||
    order.orderStatus === OrderStatusEnum.RTO_IN_TRANSIT ||
    hasCourierCollected(order, events)
  ) {
    const nextStatus =
      order.orderStatus === OrderStatusEnum.RTO_INITIATED ||
      order.orderStatus === OrderStatusEnum.RTO_IN_TRANSIT
        ? order.orderStatus
        : OrderStatusEnum.SHIPPED;
    return startInTransitCancellation(deps, order, params, nextStatus);
  }

  // --- PRE-COLLECTION (PENDING, PLACED, PROCESSING, PACKED; not yet picked up) ---
  const now = new Date();
  const hasBooking = hasCourierBooking(order);

  // Atomically claim PENDING_COURIER_CANCEL first so:
  //  - double clicks or customer + admin racing never run courier cancel twice
  //  - booking/packing/pickup jobs immediately skip this order!
  if (!params.isRetry) {
    const claim = await deps.prisma.order.updateMany({
      where: {
        id: order.id,
        ...(params.userId ? { userId: params.userId } : {}),
        orderStatus: {
          in: [
            OrderStatusEnum.PENDING,
            OrderStatusEnum.PLACED,
            OrderStatusEnum.PROCESSING,
            OrderStatusEnum.PACKED,
          ],
        },
        OR: [
          { cancellationState: null },
          { cancellationState: 'CLOSED_DELIVERED' },
        ],
      },
      data: {
        cancellationState: 'PENDING_COURIER_CANCEL',
        cancellationRequestedAt: now,
        cancellationActor: actor,
        cancellationRestock: params.restockItems !== false,
        cancelReason: params.reasonLabel,
        cancelReasonCode: params.reasonCode ?? null,
        cancelReasonOther: params.reasonOther ?? null,
        courierCancelStatus: hasBooking ? 'PENDING' : 'NOT_REQUIRED',
      },
    });

    if (claim.count === 0) {
      throw new ConflictException(
        'Cancellation is already in progress or this order can no longer be cancelled. Please refresh and try again.',
      );
    }
  }

  // No courier booking -> cancel instantly!
  if (!hasBooking) {
    return finalizeInstantCancellation(deps, order, params, {
      attempted: false,
      success: true,
      outcome: 'NOT_REQUIRED',
      message: 'No courier booking to cancel.',
    });
  }

  // Live tracking check failed (timeout/5xx) and courier booking exists:
  // DO NOT assume uncollected or blindly cancel — wait & retry safely!
  const attempts = Number(order.courierCancelAttempts ?? 0) + 1;

  if (!deps.shippingService) {
    const errorMsg = 'Shipping service unavailable; waiting to confirm courier cancellation.';
    await deps.prisma.order.update({
      where: { id: order.id },
      data: {
        cancellationState: 'PENDING_COURIER_CANCEL',
        courierCancelStatus: 'FAILED',
        courierCancelAttempts: attempts,
        courierCancelError: errorMsg,
        courierCancelNextRetryAt: computeNextCourierCancelRetry(attempts, now),
      },
    });
    await invalidateTrackingCache(deps, order.id);
    return {
      success: true,
      pending: true,
      message: buildCancellationPendingMessage(order),
      orderId: order.id,
      status: order.orderStatus,
      cancellationState: 'PENDING_COURIER_CANCEL',
      cancelReason: params.reasonLabel,
      cancelReasonCode: params.reasonCode ?? null,
      cancelReasonOther: params.reasonOther ?? null,
      stockRestored: false,
      shipmentCancellation: {
        attempted: true,
        success: false,
        outcome: 'UNAVAILABLE',
        message: errorMsg,
      },
      refund: {
        required: isPaidOnline(order),
        initiated: false,
        status: isPaidOnline(order) ? 'DEFERRED_UNTIL_RTO' : 'NOT_REQUIRED',
        amount: isPaidOnline(order) ? order.grandTotal : null,
        message: buildCancellationPendingMessage(order),
      },
    };
  }

  // Courier booking exists: CANCEL COURIER FIRST!
  let courierRes: any;
  try {
    courierRes = await deps.shippingService.cancelShipmentForOrder(order.id, {
      collected: false,
    });
  } catch (err: any) {
    courierRes = {
      success: false,
      cancelOutcome: 'TRANSIENT_ERROR',
      message: err?.message || String(err),
    };
  }

  const outcome: CourierCancelOutcome =
    courierRes.cancelOutcome || (courierRes.success ? 'CANCELLED' : 'FAILED');

  if (outcome === 'CANCELLED' && !liveCheckFailed) {
    return finalizeInstantCancellation(deps, order, params, {
      attempted: true,
      success: true,
      outcome: 'CANCELLED',
      message: courierRes.message,
    });
  }

  // If courier itself confirmed CANCELLED even though the tracking poll failed
  // (e.g. tracking endpoint flaky while edit API succeeded), trust the explicit
  // cancel confirmation!
  if (outcome === 'CANCELLED') {
    if (liveCheckFailed) {
      deps.logger.warn(
        `Tracking check failed for order ${order.orderNumber} (${liveError}), but courier confirmed cancellation.`,
      );
    }
    return finalizeInstantCancellation(deps, order, params, {
      attempted: true,
      success: true,
      outcome: 'CANCELLED',
      message: courierRes.message,
    });
  }

  if (outcome === 'ALREADY_PICKED_UP' || outcome === 'RTO_REQUESTED') {
    return startInTransitCancellation(
      deps,
      order,
      { ...params, isRetry: true },
      OrderStatusEnum.SHIPPED,
    );
  }

  if (outcome === 'OUT_FOR_DELIVERY') {
    if (actor === 'CUSTOMER') {
      await deps.prisma.order.updateMany({
        where: { id: order.id },
        data: {
          orderStatus: OrderStatusEnum.OUT_FOR_DELIVERY,
          cancellationState: null,
          cancellationRequestedAt: null,
          cancellationActor: null,
          courierCancelStatus: null,
          courierCancelError: null,
          courierCancelNextRetryAt: null,
        },
      });
      await invalidateTrackingCache(deps, order.id);
      throw new ConflictException(buildOutForDeliveryMessage(order));
    }
    return startInTransitCancellation(
      deps,
      order,
      { ...params, isRetry: true },
      OrderStatusEnum.OUT_FOR_DELIVERY,
    );
  }

  if (outcome === 'DELIVERED') {
    await deps.prisma.order.updateMany({
      where: { id: order.id },
      data: {
        orderStatus: OrderStatusEnum.DELIVERED,
        deliveryDate: order.deliveryDate || now,
        cancellationState: 'CLOSED_DELIVERED',
        courierCancelStatus: null,
        courierCancelError: null,
        courierCancelNextRetryAt: null,
      },
    });
    await invalidateTrackingCache(deps, order.id);
    throw new ConflictException(
      actor === 'CUSTOMER'
        ? 'This order has been delivered. You can request a return instead within the return window.'
        : 'Cannot cancel — courier reports this order as delivered.',
    );
  }

  // Courier failed / timed out / rejected: DO NOT cancel, DO NOT refund, DO NOT restore stock!
  const errorDetail = String(
    courierRes.message || liveError || 'Courier cancellation did not succeed.',
  ).slice(0, 500);
  const nextRetryAt = computeNextCourierCancelRetry(attempts, now);

  await deps.prisma.order.update({
    where: { id: order.id },
    data: {
      cancellationState: 'PENDING_COURIER_CANCEL',
      courierCancelStatus: 'FAILED',
      courierCancelAttempts: attempts,
      courierCancelError: errorDetail,
      courierCancelNextRetryAt: nextRetryAt,
    },
  });

  if (deps.trackingEventsService) {
    await deps.trackingEventsService
      .recordEvents(
        order.id,
        [
          {
            rawStatus: 'CANCELLATION_PENDING',
            stage: 'UPDATE',
            description: buildCancellationPendingMessage(order),
            location: null,
            eventAt: now,
          },
        ],
        {
          source: 'SYSTEM',
          awb: order.trackingNumber,
          shipmentId: order.shiprocketShipmentId,
        },
      )
      .catch(() => {});
  }

  await invalidateTrackingCache(deps, order.id);

  const pendingMsg = buildCancellationPendingMessage(order);
  return {
    success: true,
    pending: true,
    message: pendingMsg,
    orderId: order.id,
    status: order.orderStatus,
    cancellationState: 'PENDING_COURIER_CANCEL',
    cancelReason: params.reasonLabel,
    cancelReasonCode: params.reasonCode ?? null,
    cancelReasonOther: params.reasonOther ?? null,
    stockRestored: false,
    shipmentCancellation: {
      attempted: true,
      success: false,
      outcome,
      message: errorDetail,
    },
    refund: {
      required: isPaidOnline(order),
      initiated: false,
      status: isPaidOnline(order) ? 'DEFERRED_UNTIL_RTO' : 'NOT_REQUIRED',
      amount: isPaidOnline(order) ? order.grandTotal : null,
      message: pendingMsg,
    },
  };
}
