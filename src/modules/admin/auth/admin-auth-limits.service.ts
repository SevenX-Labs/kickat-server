import { Injectable } from '@nestjs/common';
import { Request } from 'express';
import { RedisThrottlerStorage } from '../../../common/throttler/redis-throttler-storage';
import { clientIp, networkOf } from '../../../common/utils/client-ip.util';
import { tooManyRequests } from '../../../common/utils/too-many-requests.util';
import { PrismaService } from '../../../prisma/prisma.service';

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const KNOWN_NETWORK_DAYS = 90;

type Limit = { max: number; seconds: number };
interface ActionLimits {
  message: string;
  /** One network, whatever accounts it tries */
  network: Limit;
  /** One network on one account */
  accountOnNetwork: Limit;
  /** All networks together on one account, except those the admin has logged in from before */
  account: Limit;
}

export const ADMIN_AUTH_LIMITS = {
  login: {
    message: 'Too many login attempts.',
    network: { max: 30, seconds: 15 * MINUTE },
    accountOnNetwork: { max: 5, seconds: 15 * MINUTE },
    // Short, because this is the one limit that strangers can fill up for the real admin
    account: { max: 20, seconds: 5 * MINUTE },
  },
  'reset-code': {
    message: 'You have asked for too many codes.',
    network: { max: 10, seconds: HOUR },
    accountOnNetwork: { max: 3, seconds: 15 * MINUTE },
    account: { max: 6, seconds: 15 * MINUTE },
  },
  'reset-guess': {
    message: 'Too many wrong codes.',
    network: { max: 20, seconds: HOUR },
    accountOnNetwork: { max: 5, seconds: 15 * MINUTE },
    // Longer: a six-digit code is much easier to guess than a password
    account: { max: 10, seconds: HOUR },
  },
} satisfies Record<string, ActionLimits>;

export type AdminAuthAction = keyof typeof ADMIN_AUTH_LIMITS;
const NEW_PASSWORD_LIMIT: Limit = { max: 10, seconds: 15 * MINUTE };

/**
 * Limits for the admin login and password reset. The general request limits skip admin routes.
 *
 * Someone who only knows an admin's ID must not be able to lock that admin out. So each network
 * is limited on its own, and the limit over all networks does not apply to networks from which
 * the admin has logged in before.
 */
@Injectable()
export class AdminAuthLimits {
  constructor(
    private readonly counter: RedisThrottlerStorage,
    private readonly prisma: PrismaService,
  ) {}

  /** Counts an attempt before it is checked, so many at once cannot get past. Throws a 429. */
  async count(
    action: AdminAuthAction,
    adminId: string,
    account: { id: string } | null,
    req: Request,
  ): Promise<void> {
    const { message, network, accountOnNetwork, account: allNetworks } = ADMIN_AUTH_LIMITS[action];
    const from = networkOf(clientIp(req));

    // Narrow limits first: one network that is refused must not fill up the shared limit
    await this.hit(`${action}:network`, from, network, message);
    await this.hit(`${action}:both`, `${adminId}:${from}`, accountOnNetwork, message);
    if (!account || !(await this.isKnownNetwork(account.id, from))) {
      await this.hit(`${action}:account`, adminId, allNetworks, message);
    }
  }

  async countNewPassword(req: Request): Promise<void> {
    const from = networkOf(clientIp(req));
    await this.hit('new-password:network', from, NEW_PASSWORD_LIMIT, 'Too many attempts.');
  }

  /** After a success, so an admin who logs in often is not counted as guessing */
  async forgive(action: AdminAuthAction, adminId: string, req: Request): Promise<void> {
    await this.counter.reset(`${adminId}:${networkOf(clientIp(req))}`, `admin-${action}:both`);
  }

  private async hit(name: string, key: string, limit: Limit, message: string): Promise<void> {
    const result = await this.counter.increment(
      key,
      limit.seconds * 1000,
      limit.max,
      0,
      `admin-${name}`,
    );
    if (result.isBlocked) throw tooManyRequests(result.timeToBlockExpire, message);
  }

  private async isKnownNetwork(adminDbId: string, network: string): Promise<boolean> {
    if (network === 'unknown') return false;
    const since = new Date(Date.now() - KNOWN_NETWORK_DAYS * 24 * HOUR * 1000);
    const sessions = await this.prisma.adminSession.findMany({
      where: { adminId: adminDbId, updatedAt: { gt: since }, ipAddress: { not: null } },
      select: { ipAddress: true },
      distinct: ['ipAddress'],
      orderBy: { updatedAt: 'desc' },
      take: 200,
    });
    return sessions.some(({ ipAddress }) => networkOf(ipAddress ?? '') === network);
  }
}
