import {
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  OrderStatusEnum,
  PaymentMethodEnum,
  PaymentStatusEnum,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { PaymentsService } from '../../payments/payments.service';
import { KickCoinsService } from '../../kickcoins/kickcoins.service';
import { CouponsService } from '../../coupons/coupons.service';
import * as crypto from 'crypto';
import { OrderTrackingEventsService } from './order-tracking-events.service';
import { ParsedTrackingEvent, parseProviderTimestamp } from './tracking-events.util';
import {
  isStockDeductedForOrder,
  restoreOrderStockOnce,
} from '../../orders/order-cancellation.util';

export const EKART_STATUS_MAP: Record<string, OrderStatusEnum> = {
  'DELIVERED': OrderStatusEnum.DELIVERED,
  'DELIVERED SUCCESSFULLY': OrderStatusEnum.DELIVERED,

  'OUT FOR DELIVERY': OrderStatusEnum.OUT_FOR_DELIVERY,
  'OUT_FOR_DELIVERY': OrderStatusEnum.OUT_FOR_DELIVERY,

  'IN TRANSIT': OrderStatusEnum.SHIPPED,
  'IN_TRANSIT': OrderStatusEnum.SHIPPED,
  'DISPATCHED': OrderStatusEnum.SHIPPED,
  'PICKED UP': OrderStatusEnum.SHIPPED,
  'PICKUP DONE': OrderStatusEnum.SHIPPED,
  'REACHED AT HUB': OrderStatusEnum.SHIPPED,
  'REACHED AT DESTINATION': OrderStatusEnum.SHIPPED,

  'ORDER PLACED': OrderStatusEnum.PACKED,
  'MANIFESTED': OrderStatusEnum.PACKED,
  'AWB ASSIGNED': OrderStatusEnum.PACKED,
  'READY TO SHIP': OrderStatusEnum.PACKED,

  'CANCELLED': OrderStatusEnum.CANCELLED,
  'CANCELED': OrderStatusEnum.CANCELLED,

  'RTO': OrderStatusEnum.RTO_INITIATED,
  'RTO INITIATED': OrderStatusEnum.RTO_INITIATED,
  'RTO IN TRANSIT': OrderStatusEnum.RTO_IN_TRANSIT,
  'RTO OUT FOR DELIVERY': OrderStatusEnum.RTO_IN_TRANSIT,
  'RTO DELIVERED': OrderStatusEnum.RTO_DELIVERED,
  'RETURNED': OrderStatusEnum.RETURNED,
};

const STATUS_PROGRESSION_RANK: Record<OrderStatusEnum, number> = {
  [OrderStatusEnum.PENDING]: 10,
  [OrderStatusEnum.PLACED]: 20,
  [OrderStatusEnum.PROCESSING]: 30,
  [OrderStatusEnum.PACKED]: 40,
  [OrderStatusEnum.SHIPPED]: 50,
  [OrderStatusEnum.OUT_FOR_DELIVERY]: 60,
  [OrderStatusEnum.DELIVERED]: 70,
  [OrderStatusEnum.RETURN_INITIATED]: 80,
  [OrderStatusEnum.RTO_INITIATED]: 82,
  [OrderStatusEnum.RTO_IN_TRANSIT]: 84,
  [OrderStatusEnum.RTO_DELIVERED]: 86,
  [OrderStatusEnum.RETURNED]: 90,
  [OrderStatusEnum.CANCELLED]: 100,
};

export interface ProcessEkartWebhookOptions {
  headers: Record<string, any>;
  body: any;
  rawBody?: string | Buffer;
}

export interface ProcessEkartWebhookResult {
  success: boolean;
  message: string;
  duplicate?: boolean;
  orderId?: string;
  orderNumber?: string;
  matched?: boolean;
  test?: boolean;
}

@Injectable()
export class EkartWebhookService {
  protected readonly logger = new Logger(this.constructor.name);
  /** Overridden by other couriers that share this processing pipeline. */
  protected readonly providerCode: string = 'EKART';
  protected readonly courierName: string = 'Ekart';

  constructor(
    protected readonly prisma: PrismaService,
    protected readonly configService: ConfigService,
    protected readonly notificationsService: NotificationsService,
    @Optional()
    protected readonly trackingEventsService?: OrderTrackingEventsService,
    @Optional()
    protected readonly paymentsService?: PaymentsService,
    @Optional()
    protected readonly kickCoinsService?: KickCoinsService,
    @Optional()
    protected readonly couponsService?: CouponsService,
  ) {}

  verifyHmacSignature(
    headers: Record<string, any>,
    rawBody?: string | Buffer,
  ): boolean {
    const secret = (
      this.configService.get<string>('EKART_WEBHOOK_SECRET', '') || ''
    ).trim();
    const isProduction = process.env.NODE_ENV === 'production';

    if (!secret) {
      if (isProduction) {
        this.logger.error(
          'Ekart webhook auth failed: EKART_WEBHOOK_SECRET is not configured in production.',
        );
        throw new UnauthorizedException(
          'EKART_WEBHOOK_SECRET is not configured in production',
        );
      }
      this.logger.warn(
        'EKART_WEBHOOK_SECRET is not configured. Processing webhook in development mode.',
      );
      return true;
    }

    const signatureHeader = this.extractHeaderValue(headers, [
      'x-ekart-hmac',
      'x-ekart-signature',
      'x-hmac-signature',
      'x-webhook-signature',
    ]);

    if (!signatureHeader) {
      this.logger.warn('Ekart webhook rejected: Missing HMAC signature header.');
      throw new UnauthorizedException('Invalid or missing Ekart webhook signature');
    }

    const bodyStr = rawBody
      ? typeof rawBody === 'string'
        ? rawBody
        : rawBody.toString('utf8')
      : '';

    const computed = crypto
      .createHmac('sha256', secret)
      .update(bodyStr)
      .digest('hex');

    const sigBuffer = Buffer.from(signatureHeader);
    const computedBuffer = Buffer.from(computed);

    if (
      sigBuffer.length !== computedBuffer.length ||
      !crypto.timingSafeEqual(sigBuffer, computedBuffer)
    ) {
      this.logger.warn('Ekart webhook rejected: HMAC signature mismatch.');
      throw new UnauthorizedException('Invalid or missing Ekart webhook signature');
    }

    return true;
  }

  protected extractHeaderValue(
    headers: Record<string, any>,
    candidateKeys: string[],
  ): string {
    if (!headers || typeof headers !== 'object') return '';
    const lowerKeys = candidateKeys.map((k) => k.toLowerCase());
    for (const [key, value] of Object.entries(headers)) {
      if (
        lowerKeys.includes(key.toLowerCase()) &&
        value !== undefined &&
        value !== null
      ) {
        return String(value).trim();
      }
    }
    return '';
  }

  extractPayloadFields(body: any) {
    if (!body || typeof body !== 'object') {
      return {
        trackingId: null,
        wbn: null,
        orderNumber: null,
        rawStatus: null,
        location: null,
        desc: null,
        attempts: null,
        edd: null,
        ctime: null,
      };
    }

    const trackingId = String(
      body.id || body.tracking_id || body.trackingId || '',
    ).trim() || null;

    const wbn = String(body.wbn || body.waybill || '').trim() || null;

    const orderNumber = String(
      body.orderNumber || body.order_number || '',
    ).trim() || null;

    const rawStatus = String(body.status || '').trim() || null;
    const location = String(body.location || '').trim() || null;
    const desc = String(body.desc || body.description || '').trim() || null;
    const attempts = body.attempts ?? null;
    const edd = body.edd ?? null;
    const ctime = body.ctime ?? null;

    return {
      trackingId,
      wbn,
      orderNumber,
      rawStatus,
      location,
      desc,
      attempts,
      edd,
      ctime,
    };
  }

  normalizeStatus(rawStatus?: string | null): OrderStatusEnum | null {
    if (!rawStatus) return null;

    const clean = rawStatus
      .trim()
      .toUpperCase()
      .replace(/[-_]+/g, ' ')
      .replace(/\s+/g, ' ');

    if (EKART_STATUS_MAP[clean]) return EKART_STATUS_MAP[clean];

    if (clean.includes('DELIVERED') && !clean.includes('UNDELIVERED')) {
      return OrderStatusEnum.DELIVERED;
    }
    if (clean.includes('OUT FOR DELIVERY')) {
      return OrderStatusEnum.OUT_FOR_DELIVERY;
    }
    if (
      clean.includes('IN TRANSIT') ||
      clean.includes('DISPATCHED') ||
      clean.includes('REACHED')
    ) {
      return OrderStatusEnum.SHIPPED;
    }
    if (clean.includes('RTO') || clean.includes('RETURN TO ORIGIN')) {
      if (clean.includes('DELIVERED')) return OrderStatusEnum.RTO_DELIVERED;
      if (clean.includes('IN TRANSIT') || clean.includes('OUT FOR DELIVERY')) return OrderStatusEnum.RTO_IN_TRANSIT;
      return OrderStatusEnum.RTO_INITIATED;
    }
    if (clean.includes('CANCEL')) {
      return OrderStatusEnum.CANCELLED;
    }

    return null;
  }

  canAdvanceStatus(
    currentStatus: OrderStatusEnum,
    newStatus: OrderStatusEnum,
    cancellationState?: string | null,
  ): boolean {
    if (currentStatus === newStatus) return false;

    if (
      currentStatus === OrderStatusEnum.DELIVERED ||
      currentStatus === OrderStatusEnum.CANCELLED ||
      currentStatus === OrderStatusEnum.RETURNED ||
      currentStatus === OrderStatusEnum.RTO_DELIVERED
    ) {
      return false;
    }

    // If the courier delivers the parcel even though cancellation was started,
    // allow advancing to DELIVERED so we close the cancellation and offer a return.
    if (
      cancellationState === 'CANCELLATION_STARTED' &&
      (newStatus === OrderStatusEnum.OUT_FOR_DELIVERY ||
        newStatus === OrderStatusEnum.DELIVERED ||
        newStatus === OrderStatusEnum.RTO_INITIATED ||
        newStatus === OrderStatusEnum.RTO_IN_TRANSIT ||
        newStatus === OrderStatusEnum.RTO_DELIVERED)
    ) {
      return true;
    }

    if (newStatus === OrderStatusEnum.CANCELLED) return true;

    if (
      newStatus === OrderStatusEnum.RETURN_INITIATED ||
      newStatus === OrderStatusEnum.RETURNED
    ) {
      return true;
    }

    const currentRank = STATUS_PROGRESSION_RANK[currentStatus] ?? 0;
    const newRank = STATUS_PROGRESSION_RANK[newStatus] ?? 0;
    return newRank > currentRank;
  }

  async findMatchingOrder(criteria: {
    trackingId?: string | null;
    wbn?: string | null;
    orderNumber?: string | null;
  }) {
    const { trackingId, wbn, orderNumber } = criteria;

    const awbCandidates = [trackingId, wbn].filter(Boolean) as string[];
    for (const awb of awbCandidates) {
      const returnRecord = await this.prisma.orderReturn.findFirst({
        where: { returnAwb: awb },
        include: {
          order: {
            include: {
              user: {
                select: { id: true, name: true, email: true, phone: true },
              },
              address: true,
            },
          },
        },
      });
      if (returnRecord) {
        return {
          order: returnRecord.order,
          matchedBy: 'returnAwb',
          orderReturn: returnRecord,
        };
      }

      const order = await this.prisma.order.findFirst({
        where: {
          OR: [{ trackingNumber: awb }, { shiprocketShipmentId: awb }],
        },
        include: {
          user: {
            select: { id: true, name: true, email: true, phone: true },
          },
          address: true,
        },
      });
      if (order) return { order, matchedBy: 'awb', orderReturn: null };
    }

    if (orderNumber) {
      const order = await this.prisma.order.findUnique({
        where: { orderNumber },
        include: {
          user: {
            select: { id: true, name: true, email: true, phone: true },
          },
          address: true,
        },
      });
      if (order)
        return { order, matchedBy: 'orderNumber', orderReturn: null };
    }

    return { order: null, matchedBy: null, orderReturn: null };
  }

  extractTrackingEvents(
    fields: ReturnType<typeof this.extractPayloadFields>,
  ): ParsedTrackingEvent[] {
    const events: ParsedTrackingEvent[] = [];

    if (fields.rawStatus) {
      const eventAt = fields.ctime
        ? parseProviderTimestamp(fields.ctime)
        : new Date();
      const normalized = this.normalizeStatus(fields.rawStatus);

      let stage: any = 'UPDATE';
      if (normalized === OrderStatusEnum.DELIVERED) stage = 'DELIVERED';
      else if (normalized === OrderStatusEnum.OUT_FOR_DELIVERY)
        stage = 'OUT_FOR_DELIVERY';
      else if (normalized === OrderStatusEnum.SHIPPED) stage = 'IN_TRANSIT';
      else if (normalized === OrderStatusEnum.PACKED) stage = 'PACKED';
      else if (normalized === OrderStatusEnum.RETURN_INITIATED)
        stage = 'RTO_INITIATED';
      else if (normalized === OrderStatusEnum.RETURNED)
        stage = 'RTO_DELIVERED';
      else if (normalized === OrderStatusEnum.CANCELLED) stage = 'CANCELLED';

      events.push({
        rawStatus: fields.rawStatus,
        stage,
        description: fields.desc || null,
        location: fields.location || null,
        eventAt: eventAt || new Date(),
      });
    }

    return events;
  }

  async processWebhook(
    options: ProcessEkartWebhookOptions,
  ): Promise<ProcessEkartWebhookResult> {
    const { headers, body, rawBody } = options;
    this.logger.log(`${this.courierName} webhook received.`);

    this.verifyHmacSignature(headers, rawBody);
    return this.processPayload(body);
  }

  /** Applies an already authenticated provider payload to its order. */
  async processPayload(body: any): Promise<ProcessEkartWebhookResult> {
    const payloadObject = body && typeof body === 'object' ? body : {};
    const fields = this.extractPayloadFields(payloadObject);
    const { trackingId, wbn, orderNumber, rawStatus, ctime } = fields;

    if (!trackingId && !wbn && !orderNumber) {
      this.logger.log(
        `${this.courierName} webhook test ping or configuration probe acknowledged.`,
      );
      return {
        success: true,
        message: `${this.courierName} webhook test ping acknowledged successfully`,
        matched: false,
        test: true,
      };
    }

    const { order, matchedBy, orderReturn } = await this.findMatchingOrder({
      trackingId,
      wbn,
      orderNumber,
    });

    if (!order) {
      this.logger.warn(
        `${this.courierName} webhook unmatched: No order found for trackingId=${trackingId}, wbn=${wbn}, orderNumber=${orderNumber}.`,
      );

      const unmatchedEventId = `${this.providerCode.toLowerCase()}_unmatched_${trackingId || wbn || orderNumber}_${rawStatus || 'status'}_${ctime || Date.now()}`;
      try {
        await this.prisma.webhookLog.create({
          data: {
            eventId: unmatchedEventId,
            event: `${this.providerCode}_${rawStatus || 'UNMATCHED'}`,
            payload: JSON.parse(JSON.stringify(payloadObject)),
            status: 'UNMATCHED',
            processedAt: new Date(),
          },
        });
      } catch {
        // Ignore duplicate log entry
      }

      return {
        success: true,
        message:
          `${this.courierName} webhook received but no matching KickAt order found.`,
        matched: false,
      };
    }

    this.logger.log(
      `${this.courierName} webhook matched order ${order.orderNumber} (id=${order.id}) via ${matchedBy}.`,
    );

    if (orderReturn) {
      const handled = await this.processReturnUpdate(orderReturn, fields);
      if (handled) return handled;
    }

    // Record tracking events
    if (this.trackingEventsService) {
      try {
        const events = this.extractTrackingEvents(fields);
        if (events.length > 0) {
          await this.trackingEventsService.recordEvents(order.id, events, {
            source: 'WEBHOOK',
            awb: trackingId || wbn || order.trackingNumber,
            shipmentId: order.shiprocketShipmentId,
          });
        }
      } catch (trackErr: unknown) {
        const msg =
          trackErr instanceof Error ? trackErr.message : String(trackErr);
        this.logger.warn(
          `Failed to persist ${this.courierName} tracking events for order ${order.orderNumber}: ${msg}`,
        );
      }
    }

    // Idempotency
    const eventId = `${this.providerCode.toLowerCase()}_${order.id}_${trackingId || wbn || 'noawb'}_${rawStatus || 'status'}_${ctime || ''}`;

    const existingLog = await this.prisma.webhookLog.findUnique({
      where: { eventId },
    });

    if (existingLog) {
      this.logger.log(
        `Duplicate ${this.courierName} webhook event ignored (eventId=${eventId}).`,
      );
      return {
        success: true,
        message: 'Webhook event already processed',
        duplicate: true,
        orderId: order.id,
        orderNumber: order.orderNumber,
      };
    }

    // Normalize status
    const normalizedStatus = this.normalizeStatus(rawStatus);
    if (rawStatus && !normalizedStatus) {
      this.logger.warn(
        `Unknown ${this.courierName} status: "${rawStatus}" for order ${order.orderNumber}.`,
      );
    }

    // Check progression
    let shouldAdvanceStatus = false;
    if (normalizedStatus) {
      if (
        this.canAdvanceStatus(
          order.orderStatus,
          normalizedStatus,
          order.cancellationState,
        )
      ) {
        shouldAdvanceStatus = true;
      } else {
        this.logger.log(
          `Ignored backward/invalid status transition from ${order.orderStatus} to ${normalizedStatus} for order ${order.orderNumber}.`,
        );
      }
    }

    // Never turn an active cancellation straight into CANCELLED via a generic webhook
    // without going through stock-once + refund-once handling.
    const isPreCollectionWebhookCancel =
      normalizedStatus === OrderStatusEnum.CANCELLED &&
      shouldAdvanceStatus &&
      !['RTO_INITIATED', 'RTO_IN_TRANSIT'].includes(order.orderStatus);

    // Build update payload
    const updateData: Prisma.OrderUpdateInput = {};

    const awb = trackingId || wbn;
    if (awb && !order.trackingNumber) {
      updateData.trackingNumber = awb;
    }
    if (!order.courierPartner) {
      updateData.courierPartner = this.courierName;
    }
    if (!order.shippingProvider) {
      updateData.shippingProvider = this.providerCode;
    }

    if (shouldAdvanceStatus && normalizedStatus) {
      updateData.orderStatus = normalizedStatus;
      if (normalizedStatus === OrderStatusEnum.DELIVERED) {
        const delDate = ctime ? new Date(ctime) : new Date();
        updateData.deliveryDate = isNaN(delDate.getTime())
          ? new Date()
          : delDate;
        if (
          order.cancellationState === 'CANCELLATION_STARTED' ||
          order.cancellationState === 'PENDING_COURIER_CANCEL'
        ) {
          updateData.cancellationState = 'CLOSED_DELIVERED';
          updateData.courierCancelStatus = null;
          updateData.courierCancelError = null;
          updateData.courierCancelNextRetryAt = null;
        }
        if (
          order.paymentMethod === PaymentMethodEnum.COD &&
          order.paymentStatus === PaymentStatusEnum.PENDING
        ) {
          updateData.paymentStatus = PaymentStatusEnum.COMPLETED;
        }
      } else if (normalizedStatus === OrderStatusEnum.RTO_DELIVERED) {
        if (order.cancellationState === 'CANCELLATION_STARTED') {
          updateData.cancellationState = 'CANCELLED';
          updateData.cancelledAt = order.cancelledAt || new Date();
          updateData.courierCancelStatus = 'CANCELLED';
          updateData.courierCancelError = null;
          updateData.courierCancelNextRetryAt = null;
        }
      } else if (isPreCollectionWebhookCancel) {
        updateData.cancellationState = 'CANCELLED';
        updateData.cancelledAt = order.cancelledAt || (ctime ? new Date(ctime) : new Date());
        updateData.cancelReason = order.cancelReason || 'Cancelled by courier';
        updateData.courierCancelStatus = 'CANCELLED';
        updateData.courierCancelError = null;
        updateData.courierCancelNextRetryAt = null;
      }
    }

    // Transaction
    let updatedOrder = order;
    let statusWasClaimed = false;
    try {
      updatedOrder = await this.prisma.$transaction(async (tx) => {
        await tx.webhookLog.create({
          data: {
            eventId,
            event: `${this.providerCode}_${rawStatus || 'UPDATE'}`,
            payload: JSON.parse(JSON.stringify(payloadObject)),
            status: 'SUCCESS',
            processedAt: new Date(),
          },
        });

        if (Object.keys(updateData).length > 0) {
          if (shouldAdvanceStatus && normalizedStatus && typeof tx.order.updateMany === 'function') {
            const claim = await tx.order.updateMany({
              where: { id: order.id, orderStatus: order.orderStatus },
              data: updateData as any,
            });
            if (claim.count === 0) {
              return order;
            }
            statusWasClaimed = true;
            if (updateData.paymentStatus === PaymentStatusEnum.COMPLETED) {
              await tx.payment.updateMany({
                where: { orderId: order.id, status: PaymentStatusEnum.PENDING },
                data: { status: PaymentStatusEnum.COMPLETED },
              });
            }
            return { ...order, ...(updateData as any) };
          }

          const res = await tx.order.update({
            where: { id: order.id },
            data: updateData,
            include: {
              user: {
                select: { id: true, name: true, email: true, phone: true },
              },
              address: true,
            },
          });
          statusWasClaimed = res.orderStatus !== order.orderStatus;

          if (updateData.paymentStatus === PaymentStatusEnum.COMPLETED) {
            await tx.payment.updateMany({
              where: { orderId: order.id, status: PaymentStatusEnum.PENDING },
              data: { status: PaymentStatusEnum.COMPLETED },
            });
          }

          return res;
        }

        return order;
      });
    } catch (err: any) {
      if (err?.code === 'P2002') {
        this.logger.log(
          `Concurrent duplicate ${this.courierName} webhook event caught for eventId=${eventId}.`,
        );
        return {
          success: true,
          message: 'Webhook event already processed',
          duplicate: true,
          orderId: order.id,
          orderNumber: order.orderNumber,
        };
      }
      this.logger.error(
        `${this.courierName} webhook transaction failed for order ${order.orderNumber}: ${err.message}`,
        err.stack,
      );
      throw err;
    }

    // Notifications
    if (
      shouldAdvanceStatus &&
      normalizedStatus &&
      updatedOrder.orderStatus !== order.orderStatus
    ) {
      this.logger.log(
        `Shipment status updated for order ${order.orderNumber}: ${order.orderStatus} -> ${updatedOrder.orderStatus}.`,
      );

      try {
        this.notificationsService.notifyOrderStatusChange({
          orderId: updatedOrder.id,
          orderNumber: updatedOrder.orderNumber,
          userId: updatedOrder.userId,
          oldStatus: order.orderStatus,
          newStatus: updatedOrder.orderStatus,
          trackingNumber: updatedOrder.trackingNumber,
          courierPartner: updatedOrder.courierPartner || this.courierName,
        });
      } catch (notifyErr: unknown) {
        const msg =
          notifyErr instanceof Error ? notifyErr.message : String(notifyErr);
        this.logger.warn(
          `Failed to dispatch status notification for order ${order.orderNumber}: ${msg}`,
        );
      }
    }

    // KickCoins: DELIVERED moves scratched coins to LOCKED and clears anti-cheat cap.
    if (
      statusWasClaimed &&
      updatedOrder.orderStatus === OrderStatusEnum.DELIVERED &&
      order.orderStatus !== OrderStatusEnum.DELIVERED &&
      this.kickCoinsService
    ) {
      await this.prisma
        .$transaction((tx) =>
          this.kickCoinsService!.handleOrderDelivered(tx, {
            orderId: updatedOrder.id,
            userId: updatedOrder.userId,
            deliveredAt: updatedOrder.deliveryDate
              ? new Date(updatedOrder.deliveryDate)
              : new Date(),
          }),
        )
        .catch((kcErr: any) =>
          this.logger.warn(
            `KickCoins handleOrderDelivered failed for ${updatedOrder.orderNumber}: ${kcErr?.message}`,
          ),
        );
    }

    // Ekart CANCELLED webhook side-effects: restore stock once + refund once.
    if (
      statusWasClaimed &&
      isPreCollectionWebhookCancel &&
      updatedOrder.orderStatus === OrderStatusEnum.CANCELLED
    ) {
      await this.handleCourierCancelledSideEffects(order);
    }

    // RTO_DELIVERED side-effects: restock inventory ONCE + initiate refund ONCE.
    if (
      statusWasClaimed &&
      updatedOrder.orderStatus === OrderStatusEnum.RTO_DELIVERED &&
      order.orderStatus !== OrderStatusEnum.RTO_DELIVERED
    ) {
      await this.handleRtoDelivered(updatedOrder);
    }

    // Record RTO initiation timestamp
    if (
      (updatedOrder.orderStatus === OrderStatusEnum.RTO_INITIATED ||
        updatedOrder.orderStatus === OrderStatusEnum.RTO_IN_TRANSIT) &&
      !order.rtoInitiatedAt
    ) {
      await this.prisma.order
        .update({
          where: { id: updatedOrder.id },
          data: { rtoInitiatedAt: new Date() },
        })
        .catch((e: any) =>
          this.logger.warn(`Failed to set rtoInitiatedAt: ${e.message}`),
        );
    }

    return {
      success: true,
      message: `${this.courierName} webhook processed successfully`,
      orderId: updatedOrder.id,
      orderNumber: updatedOrder.orderNumber,
      matched: true,
    };
  }

  /**
   * Hook for couriers whose reverse-pickup scans must update the return record
   * rather than the original order. Returning null keeps the default flow.
   */
  protected processReturnUpdate(
    _orderReturn: any,
    _fields: ReturnType<typeof this.extractPayloadFields>,
  ): Promise<ProcessEkartWebhookResult | null> {
    return Promise.resolve(null);
  }

  /** Restores stock once and refunds once when a courier webhook transitions an order to CANCELLED. */
  protected async handleCourierCancelledSideEffects(order: any): Promise<void> {
    try {
      if (isStockDeductedForOrder(order)) {
        const items =
          typeof this.prisma.orderItem?.findMany === 'function'
            ? await this.prisma.orderItem.findMany({ where: { orderId: order.id } })
            : [];
        if (items.length > 0 && order.cancellationRestock !== false) {
          await this.prisma.$transaction(async (tx) => {
            await restoreOrderStockOnce(tx, order.id, items, { restock: true });
            if (this.couponsService) {
              await this.couponsService.releaseRedemptionForOrder(
                tx,
                order.id,
                order.cancelReason || 'Cancelled by courier',
              );
            }
            if (this.kickCoinsService) {
              await this.kickCoinsService.handleOrderCancelledOrRto(tx, {
                orderId: order.id,
                userId: order.userId,
                reason: order.cancelReason || 'Cancelled by courier',
                isCustomerCancelled: order.cancellationActor === 'CUSTOMER',
              });
            }
          });
        }
      }

      if (
        order.paymentMethod !== PaymentMethodEnum.COD &&
        order.paymentStatus === PaymentStatusEnum.COMPLETED &&
        this.paymentsService
      ) {
        const refund = await this.paymentsService
          .initiateRefundForOrder({
            orderId: order.id,
            reason: order.cancelReason || 'Cancelled by courier',
          })
          .catch((err: any) => ({
            refundInitiated: false,
            message: err?.message || String(err),
          }));
        if (!refund.refundInitiated) {
          this.logger.error(
            `Refund NOT initiated for courier-cancelled order ${order.orderNumber}: ${refund.message}`,
          );
        }
      }
    } catch (err: any) {
      this.logger.error(
        `handleCourierCancelledSideEffects failed for order ${order.id}: ${err.message}`,
      );
    }
  }

  async handleRtoDelivered(order: any): Promise<void> {
    const now = new Date();

    try {
      const fullOrder = await this.prisma.order.findUnique({
        where: { id: order.id },
        include: { items: true },
      });
      if (!fullOrder) return;

      const restockResult = await this.prisma.$transaction(async (tx) => {
        let rtoClaimed = true;
        if (typeof tx.order.updateMany === 'function') {
          const rtoClaim = await tx.order.updateMany({
            where: { id: order.id, rtoDeliveredAt: null },
            data: {
              rtoDeliveredAt: now,
              ...(fullOrder.cancellationState === 'CANCELLATION_STARTED'
                ? {
                    cancellationState: 'CANCELLED',
                    cancelledAt: fullOrder.cancelledAt || now,
                    courierCancelStatus: 'CANCELLED',
                    courierCancelError: null,
                    courierCancelNextRetryAt: null,
                  }
                : {}),
            },
          });
          rtoClaimed = rtoClaim ? rtoClaim.count > 0 : true;
        } else {
          await tx.order.update({
            where: { id: order.id },
            data: { rtoDeliveredAt: now },
          });
        }

        if (!rtoClaimed) {
          return { rtoClaimed: false, restored: false, events: [] };
        }

        const shouldRestock =
          fullOrder.cancellationRestock !== false &&
          isStockDeductedForOrder(fullOrder);

        if (this.couponsService) {
          await this.couponsService.releaseRedemptionForOrder(
            tx,
            order.id,
            fullOrder.rtoReason || 'Parcel returned to origin (RTO)',
            now,
          );
        }

        if (this.kickCoinsService) {
          await this.kickCoinsService.handleOrderCancelledOrRto(tx, {
            orderId: order.id,
            userId: fullOrder.userId,
            reason: fullOrder.rtoReason || 'Parcel returned to origin (RTO)',
            isCustomerCancelled: fullOrder.cancellationActor === 'CUSTOMER',
            now,
          });
        }

        if (!shouldRestock) {
          return { rtoClaimed: true, restored: false, events: [] };
        }

        const res = await restoreOrderStockOnce(tx, order.id, fullOrder.items || [], {
          now,
          restock: true,
        });
        return { rtoClaimed: true, ...res };
      });

      if (!restockResult.rtoClaimed) {
        this.logger.log(
          `RTO delivered for order ${fullOrder.orderNumber}: already processed (duplicate skipped).`,
        );
        return;
      }

      if (restockResult.restored) {
        this.logger.log(
          `RTO delivered for order ${fullOrder.orderNumber}: inventory restocked once (${restockResult.events.length} item(s), variant-or-product only).`,
        );
      } else {
        this.logger.log(
          `RTO delivered for order ${fullOrder.orderNumber}: stock already restored or restock skipped.`,
        );
      }

      if (
        fullOrder.paymentMethod !== PaymentMethodEnum.COD &&
        fullOrder.paymentStatus === PaymentStatusEnum.COMPLETED &&
        this.paymentsService
      ) {
        // paymentStatus must still be COMPLETED here: the payments service only
        // refunds captured payments and moves the status forward itself.
        try {
          const refund = await this.paymentsService.initiateRefundForOrder({
            orderId: fullOrder.id,
            amount: fullOrder.grandTotal,
            reason:
              fullOrder.cancellationState === 'CANCELLATION_STARTED'
                ? fullOrder.cancelReason || 'Order cancelled — parcel returned to origin'
                : 'RTO — parcel returned to origin',
          });
          if (refund.refundInitiated) {
            this.logger.log(
              `Razorpay refund initiated for RTO order ${fullOrder.orderNumber}.`,
            );
          } else {
            this.logger.error(
              `Refund NOT initiated for RTO order ${fullOrder.orderNumber}: ${refund.message}`,
            );
          }
        } catch (refundErr: any) {
          this.logger.error(
            `Failed to initiate refund for RTO order ${fullOrder.orderNumber}: ${refundErr.message}`,
          );
        }
      }
    } catch (err: any) {
      this.logger.error(
        `handleRtoDelivered failed for order ${order.id}: ${err.message}`,
        err.stack,
      );
    }
  }
}
