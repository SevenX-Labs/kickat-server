import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { OrderStatusEnum, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { SettingsService } from '../settings/settings.service';
import { RequestPickupDto } from './dto/admin-shipping.dto';
import { OrderTrackingEventsService } from './order-tracking-events.service';
import { ShippingService } from './shipping.service';

const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Orders placed before 6 AM IST go with that day's pickup, later ones with the next. */
export const PICKUP_CUTOFF_MINUTES = 6 * 60;
const RETRY_FAILED_MS = 25 * 60 * 1000;
/** A request left unfinished by a crash or restart may be taken over after this. */
const STUCK_REQUEST_MS = 5 * 60 * 1000;

type PickupStatus = 'REQUESTING' | 'SCHEDULED' | 'EXISTING' | 'FAILED';

/** Calendar date, weekday and minutes since midnight in India. */
export function istClock(at: Date) {
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  const date = ist.toISOString().slice(0, 10);
  return {
    date,
    isSunday: ist.getUTCDay() === 0,
    minutes: ist.getUTCHours() * 60 + ist.getUTCMinutes(),
    midnight: new Date(Date.parse(`${date}T00:00:00Z`) - IST_OFFSET_MS),
  };
}

function formatPickup(date: string, time: string): string {
  const at = new Date(`${date}T${time.slice(0, 5)}:00Z`);
  const day = at.toLocaleDateString('en-IN', {
    timeZone: 'UTC',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
  const hour = at.getUTCHours();
  const minutes = String(at.getUTCMinutes()).padStart(2, '0');
  return `${day}, after ${hour % 12 || 12}:${minutes} ${hour < 12 ? 'AM' : 'PM'}`;
}

/**
 * One email a day for a failed pickup, and one more if the wallet is the cause.
 * Delhivery has no documented balance API; it only names the balance when it
 * refuses: "Client wallet balance is -31.7 which is less than 500.0".
 */
export function pickupAlert(date: string, parcels: number, reason: string) {
  const wallet = /wallet balance is (-?[\d.]+\d)(?: which is less than ([\d.]+\d))?/i.exec(reason);
  if (wallet) {
    const needed = wallet[2] ? ` It must be at least ₹${Number(wallet[2])}.` : '';
    return {
      key: `delhivery_wallet_${date}`,
      subject: 'Delhivery wallet balance is low - pickup not booked',
      message: `Delhivery refused today's pickup (${date}) for ${parcels} parcel(s). The wallet balance is ₹${Number(wallet[1])}.${needed} Please add money in Delhivery One. The pickup is tried again automatically until today's pickup time.`,
    };
  }
  return {
    key: `pickup_failed_${date}`,
    subject: `Courier pickup failed - ${date}`,
    message: `Today's Delhivery pickup (${date}) for ${parcels} parcel(s) could not be booked. Reason: ${reason}. It is tried again automatically until today's pickup time. You can also book it in Delhivery One.`,
  };
}

/**
 * Requests the daily Delhivery pickup without anyone opening a dashboard.
 *
 * Delhivery collects per warehouse, not per parcel, and accepts one open
 * request at a time, so a single request a day covers every waiting parcel.
 * Parcels that were not collected are still waiting the next day and are
 * therefore included again.
 */
@Injectable()
export class PickupSchedulerService {
  private readonly logger = new Logger(PickupSchedulerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly shippingService: ShippingService,
    private readonly trackingEvents: OrderTrackingEventsService,
    private readonly notifications: NotificationsService,
  ) {}

  private async getConfig() {
    const raw = await this.settings.getDeliverySettingsRaw();
    const time = String(raw.autoPickupTime);
    return {
      enabled: raw.autoPickupEnabled === true,
      time,
      skipSunday: raw.autoPickupSkipSunday === true,
      minutes: Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5)),
    };
  }

  /** Booked with Delhivery and not collected yet. */
  private waitingWhere(placedBefore?: Date): Prisma.OrderWhereInput {
    return {
      trackingNumber: { not: null },
      courierPartner: { contains: 'delhivery', mode: 'insensitive' },
      orderStatus: {
        in: [
          OrderStatusEnum.PLACED,
          OrderStatusEnum.PROCESSING,
          OrderStatusEnum.PACKED,
        ],
      },
      // Never pick up cancelled orders or orders whose cancellation is in progress.
      OR: [
        { cancellationState: null },
        { cancellationState: 'CLOSED_DELIVERED' },
      ],
      // Delhivery closed these waybills; they need a new booking.
      trackingEvents: { none: { rawStatus: 'NOT PICKED' } },
      ...(placedBefore ? { createdAt: { lt: placedBefore } } : {}),
    };
  }

  @Cron(CronExpression.EVERY_10_MINUTES)
  async handleDailyPickup(): Promise<void> {
    try {
      await this.requestTodaysPickup(new Date());
    } catch (err: any) {
      this.logger.error(`Automatic pickup failed: ${err?.message || err}`);
    }
  }

  async requestTodaysPickup(now: Date): Promise<PickupStatus | null> {
    const config = await this.getConfig();
    const clock = istClock(now);
    if (
      !config.enabled ||
      (config.skipSunday && clock.isSunday) ||
      clock.minutes < PICKUP_CUTOFF_MINUTES ||
      clock.minutes >= config.minutes ||
      this.shippingService.getShippingProvider().providerName !== 'DELHIVERY'
    ) {
      return null;
    }

    const cutoff = new Date(
      clock.midnight.getTime() + PICKUP_CUTOFF_MINUTES * 60 * 1000,
    );
    const orders = await this.prisma.order.findMany({
      where: this.waitingWhere(cutoff),
      select: { id: true, trackingNumber: true },
    });
    if (orders.length === 0) return null;
    if (!(await this.claim(clock.date, config.time, orders.length, now))) {
      return null;
    }

    try {
      const res = await this.shippingService.requestPickup({
        pickupDate: clock.date,
        pickupTime: `${config.time}:00`,
        expectedPackageCount: orders.length,
      });
      await this.finish(clock.date, 'SCHEDULED', null, res.data.pickupId);
      this.logger.log(
        `Pickup ${res.data.pickupId} requested for ${clock.date} ${config.time} (${orders.length} parcels).`,
      );
      await this.recordOnOrders(orders, clock.date, config.time, now);
      return 'SCHEDULED';
    } catch (err: any) {
      const message = String(err?.message || err).slice(0, 500);
      // One open request per warehouse: someone already asked for a pickup.
      const status = /pr_exist|already/i.test(message) ? 'EXISTING' : 'FAILED';
      await this.finish(clock.date, status, message);
      this.logger.warn(`Pickup for ${clock.date} ${status}: ${message}`);
      if (status === 'FAILED') {
        void this.notifications.alertAdmins(
          pickupAlert(clock.date, orders.length, message),
        );
      }
      return status;
    }
  }

  /** Pickup requested by hand in admin; stops the automatic one for that day. */
  async requestManually(dto: RequestPickupDto) {
    const result = await this.shippingService.requestPickup(dto);
    const time = dto.pickupTime.slice(0, 5);
    const data = {
      pickupTime: time,
      status: 'SCHEDULED',
      packageCount: dto.expectedPackageCount,
      providerPickupId: result.data.pickupId,
      message: null,
    };
    // Delhivery has accepted it: a bookkeeping problem must not look like a
    // failed request, or the admin would ask again.
    try {
      await this.prisma.pickupRequest.upsert({
        where: { pickupDate: dto.pickupDate },
        create: { pickupDate: dto.pickupDate, ...data },
        update: data,
      });
      const orders = await this.prisma.order.findMany({
        where: this.waitingWhere(),
        select: { id: true, trackingNumber: true },
      });
      await this.recordOnOrders(orders, dto.pickupDate, time, new Date());
    } catch (err: any) {
      this.logger.error(`Pickup requested but not saved: ${err?.message}`);
    }
    return result;
  }

  /** What the admin sees: today's pickup and the next automatic one. */
  async getPlan(now = new Date()) {
    const config = await this.getConfig();
    const clock = istClock(now);
    const [today, waitingParcels] = await Promise.all([
      this.prisma.pickupRequest.findUnique({
        where: { pickupDate: clock.date },
      }),
      this.prisma.order.count({ where: this.waitingWhere() }),
    ]);

    let next = clock.minutes < PICKUP_CUTOFF_MINUTES ? now : new Date(now.getTime() + DAY_MS);
    if (config.skipSunday && istClock(next).isSunday) {
      next = new Date(next.getTime() + DAY_MS);
    }
    return {
      success: true,
      data: {
        enabled: config.enabled,
        waitingParcels,
        today: today && {
          status: today.status as PickupStatus,
          when: formatPickup(today.pickupDate, today.pickupTime),
          packageCount: today.packageCount,
          pickupId: today.providerPickupId,
          message: today.message,
        },
        next: config.enabled
          ? formatPickup(istClock(next).date, config.time)
          : null,
      },
    };
  }

  /** The unique date makes sure two servers never request the same day twice. */
  private async claim(
    pickupDate: string,
    pickupTime: string,
    packageCount: number,
    now: Date,
  ): Promise<boolean> {
    const data = { pickupTime, packageCount, status: 'REQUESTING' };
    const created = await this.prisma.pickupRequest.createMany({
      data: [{ pickupDate, ...data }],
      skipDuplicates: true,
    });
    if (created.count > 0) return true;

    const retried = await this.prisma.pickupRequest.updateMany({
      where: {
        pickupDate,
        OR: [
          {
            status: 'FAILED',
            updatedAt: { lt: new Date(now.getTime() - RETRY_FAILED_MS) },
          },
          {
            status: 'REQUESTING',
            updatedAt: { lt: new Date(now.getTime() - STUCK_REQUEST_MS) },
          },
        ],
      },
      data,
    });
    return retried.count > 0;
  }

  private async finish(
    pickupDate: string,
    status: PickupStatus,
    message: string | null,
    providerPickupId: string | null = null,
  ) {
    await this.prisma.pickupRequest.update({
      where: { pickupDate },
      data: { status, message, providerPickupId },
    });
  }

  /** Shows the pickup on the admin and customer tracking timelines. */
  private async recordOnOrders(
    orders: Array<{ id: string; trackingNumber: string | null }>,
    date: string,
    time: string,
    now: Date,
  ) {
    for (const order of orders) {
      try {
        await this.trackingEvents.recordEvents(
          order.id,
          [
            {
              rawStatus: 'PICKUP SCHEDULED',
              stage: 'PACKED',
              description: `Courier pickup scheduled for ${formatPickup(date, time)}`,
              location: null,
              eventAt: now,
            },
          ],
          { source: 'SYSTEM', awb: order.trackingNumber },
        );
      } catch (err: any) {
        this.logger.warn(`Pickup event not stored: ${err?.message || err}`);
      }
    }
  }
}
