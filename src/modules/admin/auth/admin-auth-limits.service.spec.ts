import { RedisThrottlerStorage } from '../../../common/throttler/redis-throttler-storage';
import { AdminAuthAction, AdminAuthLimits } from './admin-auth-limits.service';

const ADMIN = { id: 'admin-uuid-1' };
const OFFICE = '49.36.10.20';
const from = (ip: string, headers = {}) => ({ headers, socket: { remoteAddress: ip } }) as any;
const strangers = (count: number) => Array.from({ length: count }, (_, i) => `100.64.${i}.1`);

describe('AdminAuthLimits', () => {
  let limits: AdminAuthLimits;
  let knownIps: string[];

  /** How many of the attempts got through */
  async function attempts(action: AdminAuthAction, ip: string, times: number, account = ADMIN) {
    const results = await Promise.allSettled(
      Array.from({ length: times }, () => limits.count(action, 'kickat2021', account, from(ip))),
    );
    return results.filter(({ status }) => status === 'fulfilled').length;
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-27T10:00:00Z') });
    knownIps = [OFFICE];
    // Redis is down here, so this also shows that the limits still hold then
    const redis = { countHit: jest.fn().mockResolvedValue(null), del: jest.fn() } as any;
    const prisma = {
      adminSession: {
        findMany: jest.fn(() => Promise.resolve(knownIps.map((ipAddress) => ({ ipAddress })))),
      },
    } as any;
    limits = new AdminAuthLimits(new RedisThrottlerStorage(redis), prisma);
  });
  afterEach(() => jest.useRealTimers());

  it.each([
    ['login', 5],
    ['reset-code', 3],
    ['reset-guess', 5],
  ] as const)('%s: one network gets %i tries, also when sent all at once', async (action, max) => {
    expect(await attempts(action, '1.1.1.1', 50)).toBe(max);
  });

  it('says how long to wait, and the wait is not extended by trying again', async () => {
    await attempts('login', '1.1.1.1', 6);
    jest.advanceTimersByTime(10 * 60_000);
    await expect(limits.count('login', 'kickat2021', ADMIN, from('1.1.1.1'))).rejects.toMatchObject({
      status: 429,
      response: {
        message: 'Too many login attempts. Please wait 5 minutes and try again.',
        retryAfter: 300,
      },
    });
    jest.advanceTimersByTime(5 * 60_000 + 1);
    expect(await attempts('login', '1.1.1.1', 1)).toBe(1);
  });

  it('counts fake forwarding headers and one IPv6 network as the same visitor', async () => {
    let allowed = 0;
    for (let i = 0; i < 20; i++) {
      const headers = { 'x-forwarded-for': `9.9.9.${i}`, 'cf-connecting-ip': `8.8.8.${i}` };
      await limits.count('login', 'kickat2021', ADMIN, from('1.1.1.1', headers)).then(
        () => allowed++,
        () => undefined,
      );
    }
    expect(allowed).toBe(5);
    let allowedV6 = 0;
    for (let i = 1; i <= 20; i++) allowedV6 += await attempts('login', `2401:4900:1:2::${i}`, 1);
    expect(allowedV6).toBe(5);
  });

  it('limits one network that tries many accounts', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 60 }, (_, i) => limits.count('login', `admin${i}`, null, from('1.1.1.1'))),
    );
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(30);
  });

  it.each([
    ['login', 20],
    ['reset-code', 6],
    ['reset-guess', 10],
  ] as const)('%s: many networks together get %i tries on one account', async (action, max) => {
    let allowed = 0;
    for (const ip of strangers(40)) allowed += await attempts(action, ip, 5);
    expect(allowed).toBe(max);
  });

  it.each(['login', 'reset-code', 'reset-guess'] as const)(
    '%s: the real admin still gets in during an attack, from a network they used before',
    async (action) => {
      for (const ip of strangers(40)) await attempts(action, ip, 5);
      expect(await attempts(action, OFFICE, 1)).toBe(1);
    },
  );

  it('one attacker cannot lock out the real admin on a new network', async () => {
    for (const action of ['login', 'reset-code', 'reset-guess'] as const) {
      await attempts(action, '1.1.1.1', 200);
      expect(await attempts(action, '2.2.2.2', 1)).toBe(1);
    }
  });

  it('during a large attack, a new network waits at most 5 minutes to log in', async () => {
    for (const ip of strangers(40)) await attempts('login', ip, 5);
    await expect(limits.count('login', 'kickat2021', ADMIN, from('2.2.2.2'))).rejects.toMatchObject({
      response: { retryAfter: 300 },
    });
    jest.advanceTimersByTime(5 * 60_000 + 1);
    expect(await attempts('login', '2.2.2.2', 1)).toBe(1);
  });

  it('does not count successful logins as guesses', async () => {
    for (let i = 0; i < 12; i++) {
      await limits.count('login', 'kickat2021', ADMIN, from(OFFICE));
      await limits.forgive('login', 'kickat2021', from(OFFICE));
    }
  });

  it('limits setting a new password', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 30 }, () => limits.countNewPassword(from('1.1.1.1'))),
    );
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(10);
  });
});
