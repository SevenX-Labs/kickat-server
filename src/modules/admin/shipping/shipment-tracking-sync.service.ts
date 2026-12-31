import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { OrderStatusEnum, PaymentMethodEnum, PaymentStatusEnum } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { ShippingService } from './shipping.service';
import { EkartWebhookService } from './ekart-webhook.service';
import { DelhiveryWebhookService } from './delhivery-webhook.service';
import { OrderTrackingEventsService } from './order-tracking-events.service';
import { KickCoinsService } from '../../kickcoins/kickcoins.service';
import {
  parseProviderScan,
  ParsedTrackingEvent,
  stageToForwardOrderStatus,
} from './tracking-events.util';

/** Orders whose parcel is with (or returning via) the courier. */
const IN_TRANSIT_STATUSES: OrderStatusEnum[] = [
  OrderStatusEnum.PACKED,
  OrderStatusEnum.SHIPPED,
  OrderStatusEnum.OUT_FOR_DELIVERY,
  OrderStatusEnum.RETURN_INITIATED,
  OrderStatusEnum.RTO_INITIATED,
  OrderStatusEnum.RTO_IN_TRANSIT,
];

const ACTIVE_RETURN_STATUSES = [
  'INITIATED',
  'PICKUP_SCHEDULED',
  'PICKED_UP',
  'IN_TRANSIT',
];

const RETURN_STATUS_RANK: Record<string, number> = {
  INITIATED: 0,
  PICKUP_SCHEDULED: 1,
  PICKED_UP: 2,
  IN_TRANSIT: 3,
  RETURN_RECEIVED: 4,
};

const FORWARD_RANK: Partial<Record<OrderStatusEnum, number>> = {
  [OrderStatusEnum.SHIPPED]: 1,
  [OrderStatusEnum.OUT_FOR_DELIVERY]: 2,
  [OrderStatusEnum.DELIVERED]: 3,
};

/**
 * Fallback for missed webhooks: pulls AWB tracking from the provider for
 * in-transit orders and stores the scans through the same persistence path
 * the webhook uses. Cancellation and RTO transitions stay with the webhook
 * pipeline, which owns their refund and stock side effects; providers that
 * return `latestStatusPayload` have RTO and cancellation fed through it.
 */
@Injectable()
export class ShipmentTrackingSyncService {
  private readonly logger = new Logger(ShipmentTrackingSyncService.name);
  private static readonly BATCH_LIMIT = 25;
  private isRunning = false;
  private cursorOrderId: string | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly shippingService: ShippingService,
    private readonly trackingEventsService: OrderTrackingEventsService,
    private readonly webhookService: EkartWebhookService,
    private readonly notificationsService: NotificationsService,
    @Optional()
    private readonly delhiveryWebhook?: DelhiveryWebhookService,
    @Optional()
    private readonly kickCoinsService?: KickCoinsService,
  ) {}

  private static readonly REFRESH_INTERVAL_MS = 2 * 60 * 1000;
  private static readonly REFRESH_WAIT_MS = 4000;
  /** Admin asked for the live status: wait until it is saved, not half-way. */
  private static readonly FORCED_WAIT_MS = 15000;
  private readonly lastRefresh = new Map<string, number>();

  /**
   * Best-effort refresh when someone opens a tracking page. Limited to one
   * courier call per order every two minutes, and never delays or fails the
   * page because the courier is slow; a late result is still stored.
   */
  async refreshIfStale(
    identifier: string,
    options?: { force?: boolean },
  ): Promise<void> {
    try {
      const order = await this.prisma.order.findFirst({
        where: {
          OR: [
            { id: identifier },
            { orderNumber: identifier },
            { trackingNumber: identifier },
          ],
          orderStatus: { in: IN_TRANSIT_STATUSES },
          trackingNumber: { not: null },
        },
        select: { id: true },
      });
      if (!order) return;

      const now = Date.now();
      const interval = ShipmentTrackingSyncService.REFRESH_INTERVAL_MS;
      if (
        !options?.force &&
        now - (this.lastRefresh.get(order.id) ?? 0) < interval
      ) {
        return;
      }
      for (const [id, at] of this.lastRefresh) {
        if (now - at >= interval) this.lastRefresh.delete(id);
      }
      this.lastRefresh.set(order.id, now);

      let timer: NodeJS.Timeout | undefined;
      const sync = this.syncOrderTracking(order.id).catch((err: any) =>
        this.logger.warn(`Tracking refresh failed: ${err?.message || err}`),
      );
      await Promise.race([
        sync,
        new Promise((resolve) => {
          timer = setTimeout(
            resolve,
            options?.force
              ? ShipmentTrackingSyncService.FORCED_WAIT_MS
              : ShipmentTrackingSyncService.REFRESH_WAIT_MS,
          );
        }),
      ]);
      clearTimeout(timer);
    } catch (err: any) {
      this.logger.warn(`Tracking refresh failed: ${err?.message || err}`);
    }
  }

  /**
   * Pulls and stores tracking for one order on demand. Returns the number of
   * new events stored. Throws on provider errors so callers can decide.
   */
  async syncOrderTracking(orderId: string): Promise<{
    synced: boolean;
    newEvents: number;
    statusAdvancedTo?: OrderStatusEnum;
    message: string;
  }> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        orderNumber: true,
        userId: true,
        orderStatus: true,
        cancellationState: true,
        paymentMethod: true,
        paymentStatus: true,
        trackingNumber: true,
        courierPartner: true,
        shippingProvider: true,
        estimatedDelivery: true,
        shiprocketShipmentId: true,
      },
    });

    if (!order) {
      return { synced: false, newEvents: 0, message: 'Order not found' };
    }
    if (!order.trackingNumber) {
      return { synced: false, newEvents: 0, message: 'No AWB assigned yet' };
    }

    const provider = this.shippingService.getProviderForShipment(order);
    if (typeof provider.getShipmentTrackingByAwb !== 'function') {
      return {
        synced: false,
        newEvents: 0,
        message: `Provider ${provider.providerName} does not support AWB tracking`,
      };
    }

    const result = await provider.getShipmentTrackingByAwb(
      order.trackingNumber,
    );
    const events = (result.activities || [])
      .map((a) => parseProviderScan(a))
      .filter((e): e is ParsedTrackingEvent => !!e);

    const newEvents = await this.trackingEventsService.recordEvents(
      order.id,
      events,
      {
        source: 'POLL',
        awb: order.trackingNumber,
        shipmentId: order.shiprocketShipmentId,
      },
    );

    const etd = result.etd ? new Date(result.etd) : null;
    if (
      etd &&
      !isNaN(etd.getTime()) &&
      etd.getTime() !== order.estimatedDelivery?.getTime()
    ) {
      await this.prisma.order.updateMany({
        where: { id: order.id },
        data: { estimatedDelivery: etd },
      });
    }

    if (
      this.delhiveryWebhook &&
      result.latestStatusPayload &&
      events.some(
        (e) => e.stage.startsWith('RTO_') || e.stage === 'CANCELLED',
      )
    ) {
      await this.delhiveryWebhook.processPayload(result.latestStatusPayload);
    } else if (
      !result.latestStatusPayload &&
      events.some((e) => e.stage === 'RTO_DELIVERED')
    ) {
      // Providers without latestStatusPayload (e.g. Ekart polling): route
      // RTO_DELIVERED through the shared webhook pipeline so stock + refund run once.
      const claim = await this.prisma.order.updateMany({
        where: {
          id: order.id,
          orderStatus: {
            notIn: [
              OrderStatusEnum.DELIVERED,
              OrderStatusEnum.CANCELLED,
              OrderStatusEnum.RETURNED,
              OrderStatusEnum.RTO_DELIVERED,
            ],
          },
        },
        data: { orderStatus: OrderStatusEnum.RTO_DELIVERED },
      });
      if (claim.count > 0) {
        await this.webhookService.handleRtoDelivered({
          ...order,
          orderStatus: OrderStatusEnum.RTO_DELIVERED,
        });
      }
    }

    const statusAdvancedTo = await this.advanceOrderStatusFromEvents(
      order,
      events,
    );

    return {
      synced: true,
      newEvents,
      ...(statusAdvancedTo ? { statusAdvancedTo } : {}),
      message: `Synced ${events.length} provider event(s), ${newEvents} new`,
    };
  }

  private async advanceOrderStatusFromEvents(
    order: {
      id: string;
      orderNumber: string;
      userId: string;
      orderStatus: OrderStatusEnum;
      cancellationState?: string | null;
      paymentMethod?: PaymentMethodEnum | null;
      paymentStatus?: PaymentStatusEnum | null;
      trackingNumber: string | null;
      courierPartner: string | null;
      estimatedDelivery: Date | null;
    },
    events: ParsedTrackingEvent[],
  ): Promise<OrderStatusEnum | undefined> {
    // RTO / cancellation have refund and stock side effects owned by the
    // webhook flow; never infer a forward status for such a shipment.
    if (
      events.some((e) =>
        ['CANCELLED', 'RTO_INITIATED', 'RTO_DELIVERED'].includes(e.stage),
      )
    ) {
      return undefined;
    }

    let target: OrderStatusEnum | null = null;
    for (const e of events) {
      const status = stageToForwardOrderStatus(e.stage);
      if (
        status &&
        (!target || (FORWARD_RANK[status] ?? 0) > (FORWARD_RANK[target] ?? 0))
      ) {
        target = status;
      }
    }

    if (
      !target ||
      !this.webhookService.canAdvanceStatus(
        order.orderStatus,
        target,
        order.cancellationState,
      )
    ) {
      return undefined;
    }

    const updateData: any = { orderStatus: target };
    if (target === OrderStatusEnum.DELIVERED) {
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
    }

    // Optimistic: only advance if no webhook moved the order meanwhile.
    const res = await this.prisma.order.updateMany({
      where: { id: order.id, orderStatus: order.orderStatus },
      data: updateData,
    });
    if (res.count === 0) return undefined;

    if (updateData.paymentStatus === PaymentStatusEnum.COMPLETED) {
      await this.prisma.payment.updateMany({
        where: { orderId: order.id, status: PaymentStatusEnum.PENDING },
        data: { status: PaymentStatusEnum.COMPLETED },
      });
    }

    if (target === OrderStatusEnum.DELIVERED && this.kickCoinsService) {
      await this.prisma
        .$transaction((tx) =>
          this.kickCoinsService!.handleOrderDelivered(tx, {
            orderId: order.id,
            userId: order.userId,
            deliveredAt: new Date(),
          }),
        )
        .catch((kcErr: any) =>
          this.logger.warn(
            `KickCoins handleOrderDelivered (poll) failed for ${order.orderNumber}: ${kcErr?.message}`,
          ),
        );
    }

    this.logger.log(
      `Tracking sync advanced order ${order.orderNumber}: ${order.orderStatus} -> ${target}.`,
    );

    try {
      this.notificationsService.notifyOrderStatusChange({
        orderId: order.id,
        orderNumber: order.orderNumber,
        userId: order.userId,
        oldStatus: order.orderStatus,
        newStatus: target,
        trackingNumber: order.trackingNumber,
        courierPartner: order.courierPartner,
        estimatedDelivery: order.estimatedDelivery,
      });
    } catch (notifyErr: any) {
      this.logger.warn(
        `Failed to dispatch notification for order ${order.orderNumber}: ${notifyErr?.message || notifyErr}`,
      );
    }

    return target;
  }

  @Cron(CronExpression.EVERY_10_MINUTES)
  async handleInTransitTrackingSync() {
    if (this.isRunning) return { processed: 0, newEvents: 0 };
    this.isRunning = true;
    try {
      return await this.syncInTransitOrders();
    } catch (error: any) {
      this.logger.error(
        'Error during tracking sync scan',
        error?.stack || error,
      );
      return { processed: 0, newEvents: 0 };
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * Walks in-transit orders in id order, BATCH_LIMIT per run, resuming from
   * the last processed id so every order is eventually revisited.
   */
  async syncInTransitOrders(): Promise<{
    processed: number;
    newEvents: number;
  }> {
    const orders = await this.prisma.order.findMany({
      where: {
        orderStatus: { in: IN_TRANSIT_STATUSES },
        trackingNumber: { not: null },
        ...(this.cursorOrderId ? { id: { gt: this.cursorOrderId } } : {}),
      },
      orderBy: { id: 'asc' },
      take: ShipmentTrackingSyncService.BATCH_LIMIT,
      select: { id: true, orderNumber: true },
    });

    this.cursorOrderId =
      orders.length === ShipmentTrackingSyncService.BATCH_LIMIT
        ? orders[orders.length - 1].id
        : null;

    let newEvents = 0;
    for (const order of orders) {
      try {
        const res = await this.syncOrderTracking(order.id);
        newEvents += res.newEvents;
      } catch (err: any) {
        this.logger.warn(
          `Tracking sync failed for order ${order.orderNumber}: ${err?.message || err}`,
        );
      }
    }

    // Also poll return shipments with active AWBs
    const returnsSynced = await this.syncReturnShipments();

    return {
      processed: orders.length + returnsSynced.processed,
      newEvents: newEvents + returnsSynced.newEvents,
    };
  }

  /**
   * Polls return shipments with active AWBs and updates their status based
   * on live tracking data from the shipping provider.
   */
  private cursorReturnId: string | null = null;

  private async syncReturnShipments(): Promise<{
    processed: number;
    newEvents: number;
  }> {
    const returns = await this.prisma.orderReturn.findMany({
      where: {
        returnAwb: { not: null },
        status: { in: ACTIVE_RETURN_STATUSES },
        ...(this.cursorReturnId
          ? { id: { gt: this.cursorReturnId } }
          : {}),
      },
      orderBy: { id: 'asc' },
      take: ShipmentTrackingSyncService.BATCH_LIMIT,
      select: {
        id: true,
        returnAwb: true,
        courierPartner: true,
        status: true,
        orderId: true,
        order: {
          select: { id: true, orderNumber: true, userId: true },
        },
      },
    });

    this.cursorReturnId =
      returns.length === ShipmentTrackingSyncService.BATCH_LIMIT
        ? returns[returns.length - 1].id
        : null;

    let processed = 0;
    let newEvents = 0;

    for (const ret of returns) {
      if (!ret.returnAwb) continue;
      try {
        const provider = this.shippingService.getProviderForShipment(ret);
        const tracking = await provider.getReturnTracking(ret.returnAwb);
        if (!tracking?.checkpoints?.length) continue;

        const newStatus = this.deriveReturnStatus(tracking.currentStatus);
        if (
          newStatus &&
          newStatus !== ret.status &&
          RETURN_STATUS_RANK[newStatus] > (RETURN_STATUS_RANK[ret.status] ?? 0)
        ) {
          const updateData: any = { status: newStatus };
          if (newStatus === 'RETURN_RECEIVED') {
            updateData.refundedAt = new Date();
          }

          await this.prisma.orderReturn.update({
            where: { id: ret.id },
            data: updateData,
          });

          this.logger.log(
            `Return sync advanced return ${ret.id} (order ${ret.order?.orderNumber}): ${ret.status} -> ${newStatus}`,
          );

          if (newStatus === 'RETURN_RECEIVED') {
            try {
              this.notificationsService.notifyReturnStatus({
                orderId: ret.orderId,
                orderNumber: ret.order?.orderNumber || '',
                userId: ret.order?.userId || '',
                status: 'RETURN_RECEIVED',
              });
            } catch {}
          }
        }

        processed++;
        newEvents += tracking.checkpoints.length;
      } catch (err: any) {
        this.logger.warn(
          `Return tracking sync failed for return ${ret.id}: ${err?.message || err}`,
        );
      }
    }

    return { processed, newEvents };
  }

  private deriveReturnStatus(
    providerStatus: string | undefined | null,
  ): string | null {
    if (!providerStatus) return null;
    const normalized = providerStatus.toUpperCase().trim();

    if (normalized.includes('DELIVERED') || normalized === 'DL') {
      return 'RETURN_RECEIVED';
    }
    if (normalized.includes('IN TRANSIT') || normalized.includes('IN_TRANSIT')) {
      return 'IN_TRANSIT';
    }
    if (
      normalized.includes('PICKED UP') ||
      normalized.includes('PICKUP DONE') ||
      normalized.includes('PICKED_UP')
    ) {
      return 'PICKED_UP';
    }
    return null;
  }
}
