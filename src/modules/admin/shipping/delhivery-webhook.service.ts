import { Injectable, UnauthorizedException } from '@nestjs/common';
import {
  OrderStatusEnum,
  PaymentMethodEnum,
  PaymentStatusEnum,
} from '@prisma/client';
import * as crypto from 'crypto';
import {
  EkartWebhookService,
  ProcessEkartWebhookResult,
} from './ekart-webhook.service';
import { delhiveryTimeMs, mapDelhiveryStatus } from './delhivery-status.util';
import {
  mapProviderStatusToStage,
  ParsedTrackingEvent,
} from './tracking-events.util';
import {
  isStockDeductedForOrder,
  restoreOrderStockOnce,
} from '../../orders/order-cancellation.util';

const RETURN_PROGRESS = [
  'INITIATED',
  'PICKUP_SCHEDULED',
  'PICKED_UP',
  'IN_TRANSIT',
  'RETURN_RECEIVED',
];

const RETURN_STATUS_BY_LABEL: Record<string, string> = {
  'PICKUP SCHEDULED': 'PICKUP_SCHEDULED',
  'OUT FOR PICKUP': 'PICKUP_SCHEDULED',
  'IN TRANSIT': 'IN_TRANSIT',
  DELIVERED: 'RETURN_RECEIVED',
};

/** A cancellation at the courier can only cancel an undelivered order. */
const CANCELLABLE_STATUSES: OrderStatusEnum[] = [
  OrderStatusEnum.PLACED,
  OrderStatusEnum.PROCESSING,
  OrderStatusEnum.PACKED,
  OrderStatusEnum.SHIPPED,
];

/**
 * Delhivery scan push. Shares matching, idempotency, status progression,
 * notifications and RTO side effects with the generic courier pipeline and only
 * replaces authentication and payload parsing.
 */
@Injectable()
export class DelhiveryWebhookService extends EkartWebhookService {
  protected override readonly providerCode = 'DELHIVERY';
  protected override readonly courierName = 'Delhivery';

  /**
   * Delhivery does not sign payloads; it sends whatever static header the
   * client asks for, so the shared secret is compared directly.
   */
  override verifyHmacSignature(headers: Record<string, any>): boolean {
    const secret = (
      this.configService.get<string>('DELHIVERY_WEBHOOK_SECRET', '') || ''
    ).trim();

    if (!secret) {
      if (process.env.NODE_ENV === 'production') {
        this.logger.error('DELHIVERY_WEBHOOK_SECRET is not configured.');
        throw new UnauthorizedException('Webhook secret is not configured');
      }
      this.logger.warn(
        'DELHIVERY_WEBHOOK_SECRET is not configured. Accepting webhook in development mode.',
      );
      return true;
    }

    const supplied = this.extractHeaderValue(headers, [
      'authorization',
      'x-webhook-secret',
    ]).replace(/^(bearer|token)\s+/i, '');
    const digest = (value: string) =>
      crypto.createHash('sha256').update(value).digest();
    if (!crypto.timingSafeEqual(digest(supplied), digest(secret))) {
      this.logger.warn('Delhivery webhook rejected: invalid secret.');
      throw new UnauthorizedException('Invalid webhook credentials');
    }
    return true;
  }

  override extractPayloadFields(body: any) {
    const shipment = body?.Shipment || {};
    const status = shipment.Status || {};
    const text = (value: unknown) => String(value ?? '').trim() || null;
    return {
      trackingId: text(shipment.AWB),
      wbn: null,
      orderNumber: text(shipment.ReferenceNo),
      rawStatus: mapDelhiveryStatus(
        status.Status,
        status.StatusType,
        status.Instructions,
        status.StatusCode ?? shipment.NSLCode,
      ),
      location: text(status.StatusLocation),
      desc: text(status.Instructions),
      attempts: null,
      edd: null,
      ctime: delhiveryTimeMs(status.StatusDateTime),
    };
  }

  override extractTrackingEvents(
    fields: ReturnType<typeof this.extractPayloadFields>,
  ): ParsedTrackingEvent[] {
    if (!fields.rawStatus) return [];
    return [
      {
        rawStatus: fields.rawStatus,
        stage: mapProviderStatusToStage(fields.rawStatus) ?? 'UPDATE',
        description: fields.desc,
        location: fields.location,
        eventAt: fields.ctime ? new Date(fields.ctime) : null,
      },
    ];
  }

  override async processPayload(
    body: any,
  ): Promise<ProcessEkartWebhookResult> {
    const fields = this.extractPayloadFields(body);
    if (fields.rawStatus !== 'CANCELLED') return super.processPayload(body);

    // Matched by AWB only: a late cancellation of an old waybill must not
    // cancel an order that has since been booked again.
    const { order, orderReturn } = await this.findMatchingOrder({
      trackingId: fields.trackingId,
    });
    if (orderReturn) return super.processPayload(body);
    if (!order || order.trackingNumber !== fields.trackingId) {
      return {
        success: true,
        matched: false,
        message: 'Cancellation ignored: no order uses this waybill',
      };
    }
    return this.cancelOrderFromCourier(order, fields);
  }

  /**
   * Mirrors an admin cancellation when the shipment was cancelled in Delhivery:
   * status, stock, customer notification and refund of a captured payment.
   */
  private async cancelOrderFromCourier(
    order: any,
    fields: ReturnType<typeof this.extractPayloadFields>,
  ): Promise<ProcessEkartWebhookResult> {
    await this.trackingEventsService
      ?.recordEvents(order.id, this.extractTrackingEvents(fields), {
        source: 'WEBHOOK',
        awb: fields.trackingId,
        shipmentId: order.shiprocketShipmentId,
      })
      .catch((err: any) =>
        this.logger.warn(`Failed to store cancellation event: ${err?.message}`),
      );

    // The conditional update is the claim: a webhook, a poll and an admin
    // cancelling at the same time restock and refund only once.
    const claimed = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.order.updateMany({
        where: {
          id: order.id,
          trackingNumber: fields.trackingId,
          orderStatus: { in: CANCELLABLE_STATUSES },
        },
        data: {
          orderStatus: OrderStatusEnum.CANCELLED,
          cancellationState: 'CANCELLED',
          cancelledAt: fields.ctime ? new Date(fields.ctime) : new Date(),
          cancelReason: order.cancelReason || 'Shipment cancelled by seller',
          courierCancelStatus: 'CANCELLED',
          courierCancelError: null,
          courierCancelNextRetryAt: null,
        },
      });
      if (count === 0) return false;

      if (isStockDeductedForOrder(order) && order.cancellationRestock !== false) {
        const items = await tx.orderItem.findMany({
          where: { orderId: order.id },
        });
        await restoreOrderStockOnce(tx, order.id, items, { restock: true });
      }
      if (this.couponsService) {
        await this.couponsService.releaseRedemptionForOrder(
          tx,
          order.id,
          order.cancelReason || 'Shipment cancelled by seller',
        );
      }
      if (this.kickCoinsService) {
        await this.kickCoinsService.handleOrderCancelledOrRto(tx, {
          orderId: order.id,
          userId: order.userId,
          reason: order.cancelReason || 'Shipment cancelled by seller',
          isCustomerCancelled: order.cancellationActor === 'CUSTOMER',
        });
      }
      return true;
    });

    const result = {
      success: true,
      matched: true,
      orderId: order.id,
      orderNumber: order.orderNumber,
    };
    if (!claimed) {
      return { ...result, duplicate: true, message: 'Nothing to cancel' };
    }

    this.logger.log(
      `Order ${order.orderNumber} cancelled because its Delhivery shipment ${fields.trackingId} was cancelled.`,
    );
    this.notificationsService.notifyOrderStatusChange({
      orderId: order.id,
      orderNumber: order.orderNumber,
      userId: order.userId,
      oldStatus: order.orderStatus,
      newStatus: OrderStatusEnum.CANCELLED,
    });

    if (
      order.paymentMethod !== PaymentMethodEnum.COD &&
      order.paymentStatus === PaymentStatusEnum.COMPLETED
    ) {
      const refund = await this.paymentsService
        ?.initiateRefundForOrder({
          orderId: order.id,
          reason: 'Shipment cancelled by seller',
        })
        .catch((err: any) => ({
          refundInitiated: false,
          message: err?.message || String(err),
        }));
      if (!refund?.refundInitiated) {
        this.logger.error(
          `Refund NOT initiated for cancelled order ${order.orderNumber}: ${refund?.message || 'payments service unavailable'}`,
        );
      }
    }
    return { ...result, message: 'Order cancelled' };
  }

  protected override async processReturnUpdate(
    orderReturn: any,
    fields: ReturnType<typeof this.extractPayloadFields>,
  ): Promise<ProcessEkartWebhookResult> {
    const next = RETURN_STATUS_BY_LABEL[fields.rawStatus || ''];
    const currentRank = RETURN_PROGRESS.indexOf(orderReturn.status);
    if (
      next &&
      currentRank >= 0 &&
      RETURN_PROGRESS.indexOf(next) > currentRank
    ) {
      const { count } = await this.prisma.orderReturn.updateMany({
        where: { id: orderReturn.id, status: orderReturn.status },
        data: { status: next },
      });
      if (count > 0 && next === 'RETURN_RECEIVED') {
        this.notificationsService.notifyReturnStatus({
          orderId: orderReturn.orderId,
          orderNumber: orderReturn.order?.orderNumber || '',
          userId: orderReturn.userId,
          status: 'RETURN_RECEIVED',
        });
      }
    }
    return {
      success: true,
      message: 'Delhivery return update processed successfully',
      orderId: orderReturn.orderId,
      orderNumber: orderReturn.order?.orderNumber,
      matched: true,
    };
  }
}
