import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
import { NotificationsService } from '../notifications/notifications.service';
import { StockAlertService } from '../notifications/stock-alert.service';
import { PaymentsService } from '../payments/payments.service';
import { ShippingService } from '../admin/shipping/shipping.service';
import { OrderTrackingEventsService } from '../admin/shipping/order-tracking-events.service';
import { CouponsService } from '../coupons/coupons.service';
import { executeOrderCancellation } from './order-cancellation-flow.util';

/**
 * Safely retries pre-collection (and failed RTO recall) courier cancellations
 * saved in PENDING_COURIER_CANCEL or CANCELLATION_STARTED with courierCancelStatus='FAILED'.
 */
@Injectable()
export class OrderCancellationRetryService {
  private readonly logger = new Logger(OrderCancellationRetryService.name);
  private static readonly BATCH_LIMIT = 25;
  private static readonly MAX_AUTO_ATTEMPTS = 10;
  private isRunning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly notificationsService: NotificationsService,
    private readonly stockAlertService: StockAlertService,
    @Optional() private readonly paymentsService?: PaymentsService,
    @Optional() private readonly shippingService?: ShippingService,
    @Optional() private readonly trackingEventsService?: OrderTrackingEventsService,
    @Optional() private readonly couponsService?: CouponsService,
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async handlePendingCourierCancellations(): Promise<{ processed: number }> {
    if (this.isRunning) return { processed: 0 };
    this.isRunning = true;
    try {
      return await this.retryDueCancellations();
    } catch (err: any) {
      this.logger.error(
        `Pending courier cancellation retry scan failed: ${err?.message || err}`,
      );
      return { processed: 0 };
    } finally {
      this.isRunning = false;
    }
  }

  async retryDueCancellations(now = new Date()): Promise<{ processed: number }> {
    const dueOrders = await this.prisma.order.findMany({
      where: {
        cancellationState: {
          in: ['PENDING_COURIER_CANCEL', 'CANCELLATION_STARTED'],
        },
        courierCancelStatus: { in: ['FAILED', 'PENDING'] },
        courierCancelAttempts: {
          lt: OrderCancellationRetryService.MAX_AUTO_ATTEMPTS,
        },
        OR: [
          { courierCancelNextRetryAt: null },
          { courierCancelNextRetryAt: { lte: now } },
        ],
      },
      include: { items: true },
      orderBy: { cancellationRequestedAt: 'asc' },
      take: OrderCancellationRetryService.BATCH_LIMIT,
    });

    let processed = 0;
    for (const order of dueOrders) {
      try {
        await executeOrderCancellation(
          {
            prisma: this.prisma,
            logger: this.logger,
            redis: this.redis,
            shippingService: this.shippingService,
            paymentsService: this.paymentsService,
            notificationsService: this.notificationsService,
            stockAlertService: this.stockAlertService,
            trackingEventsService: this.trackingEventsService,
            couponsService: this.couponsService,
          },
          {
            order,
            actor: order.cancellationActor === 'ADMIN' ? 'ADMIN' : 'CUSTOMER',
            reasonLabel: order.cancelReason || 'Cancellation requested',
            reasonCode: order.cancelReasonCode,
            reasonOther: order.cancelReasonOther,
            restockItems: order.cancellationRestock !== false,
            isRetry: true,
          },
        );
        processed++;
      } catch (err: any) {
        this.logger.warn(
          `Retry cancellation skipped/failed for order ${order.orderNumber}: ${err?.message || err}`,
        );
      }
    }

    return { processed };
  }
}
