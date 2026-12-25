import { Injectable, UnauthorizedException } from '@nestjs/common';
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
      rawStatus: mapDelhiveryStatus(status.Status, status.StatusType),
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
