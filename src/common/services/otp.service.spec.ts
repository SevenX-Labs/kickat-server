import { HttpException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OtpType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { OtpService } from './otp.service';

const { SMS, EMAIL } = OtpType;
const PHONE = '9876543210';

/** Just enough of the otp_logs table to run the real rules */
function fakePrisma() {
  let rows: any[] = [];
  const matches = (row: any, where: any): boolean =>
    Object.entries<any>(where).every(([field, want]) => {
      const value = row[field];
      if (want?.in) return want.in.includes(value);
      if (want?.gt !== undefined) return value > want.gt;
      if (want?.lt !== undefined) return value < want.lt;
      return value === want;
    });
  const newestFirst = (where: any) =>
    rows.filter((row) => matches(row, where)).sort((a, b) => b.createdAt - a.createdAt);
  const otpLog = {
    findMany: async ({ where }: any) => newestFirst(where).map((row) => ({ ...row })),
    findFirst: async ({ where }: any) => (newestFirst(where)[0] ? { ...newestFirst(where)[0] } : null),
    create: async ({ data }: any) => rows.push({ id: `otp-${rows.length}`, attempts: 0, isUsed: false, ...data }),
    updateMany: async ({ where, data }: any) => {
      const found = rows.filter((row) => matches(row, where));
      for (const row of found) {
        if (data.attempts) row.attempts += data.attempts.increment;
        if (data.isUsed !== undefined) row.isUsed = data.isUsed;
      }
      return { count: found.length };
    },
    deleteMany: async ({ where }: any) => {
      const before = rows.length;
      rows = rows.filter((row) => !matches(row, where));
      return { count: before - rows.length };
    },
  };
  const prisma = {
    otpLog,
    $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]),
    $transaction: (work: any) => work(prisma),
  };
  return prisma;
}

describe('OtpService', () => {
  let prisma: ReturnType<typeof fakePrisma>;
  let otp: OtpService;

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-27T10:00:00Z') });
    prisma = fakePrisma();
    otp = new OtpService(prisma as unknown as PrismaService, { get: () => 'test-secret' } as unknown as ConfigService);
  });
  afterEach(() => jest.useRealTimers());

  const passSeconds = (seconds: number) => jest.setSystemTime(Date.now() + seconds * 1000);
  const refusal = async (work: Promise<unknown>): Promise<any> => {
    const error = await work.then(
      () => null,
      (e) => e,
    );
    expect(error).toBeInstanceOf(HttpException);
    expect(error.getStatus()).toBe(429);
    return error.getResponse();
  };
  const wrongCodeFor = (code: string) => (code === '111111' ? '222222' : '111111');

  describe('sending', () => {
    it('makes customers wait 60 seconds and says how long is left', async () => {
      await otp.create(PHONE, SMS);
      passSeconds(30);
      expect(await refusal(otp.create(PHONE, SMS))).toEqual({
        message: 'Please wait 30 seconds and try again.',
        retryAfter: 30,
      });
      passSeconds(30);
      await expect(otp.create(PHONE, SMS)).resolves.toMatch(/^\d{6}$/);
    });

    it('sends at most 5 codes an hour', async () => {
      for (let i = 0; i < 5; i++) {
        await otp.create(PHONE, SMS);
        passSeconds(60);
      }
      const { message } = await refusal(otp.create(PHONE, SMS));
      expect(message).toBe('You have asked for too many codes. Please wait 55 minutes and try again.');
    });

    it('sends at most 10 codes a day, also when the hourly cleanup runs', async () => {
      for (let i = 0; i < 10; i++) {
        await otp.create(PHONE, SMS);
        passSeconds(30 * 60);
        await otp.deleteOldRecords();
      }
      const { message } = await refusal(otp.create(PHONE, SMS));
      expect(message).toBe('You have asked for too many codes. Please wait 19 hours and try again.');
      passSeconds(19 * 60 * 60);
      await expect(otp.create(PHONE, SMS)).resolves.toBeDefined();
    });

    it('counts a number with and without +91 as the same phone', async () => {
      await otp.create(PHONE, SMS);
      await refusal(otp.create(`+91${PHONE}`, SMS));
    });

    it('does not count other phones', async () => {
      await otp.create(PHONE, SMS);
      await expect(otp.create('9876543211', SMS)).resolves.toBeDefined();
    });

    it('refuses a second request while another one for that phone is still running', async () => {
      prisma.$queryRaw.mockResolvedValue([{ locked: false }]);
      await refusal(otp.create(PHONE, SMS));
    });
  });

  describe('checking', () => {
    it('accepts the right code once', async () => {
      const code = await otp.create(PHONE, SMS);
      await otp.verify(PHONE, SMS, code);
      await expect(otp.verify(PHONE, SMS, code)).rejects.toThrow(UnauthorizedException);
    });

    it('refuses even the right code after 5 wrong ones', async () => {
      const code = await otp.create(PHONE, SMS);
      for (let i = 0; i < 5; i++) {
        await expect(otp.verify(PHONE, SMS, wrongCodeFor(code))).rejects.toThrow(UnauthorizedException);
      }
      const { message } = { message: (await otp.verify(PHONE, SMS, code).catch((e) => e)).message };
      expect(message).toBe('Too many wrong codes. Please request a new OTP.');
    });

    it('checks no more than 5 of many guesses sent at once', async () => {
      const code = await otp.create(PHONE, SMS);
      const results = await Promise.allSettled(
        Array.from({ length: 100 }, () => otp.verify(PHONE, SMS, wrongCodeFor(code))),
      );
      const checked = results.filter((r) => r.status === 'rejected' && r.reason instanceof UnauthorizedException);
      expect(checked).toHaveLength(5);
    });

    it('accepts only the newest code', async () => {
      const first = await otp.create(PHONE, SMS);
      passSeconds(60);
      const second = await otp.create(PHONE, SMS);
      if (first !== second) await expect(otp.verify(PHONE, SMS, first)).rejects.toThrow(UnauthorizedException);
      await expect(otp.verify(PHONE, SMS, second)).resolves.toBeUndefined();
    });

    it('refuses a code after 5 minutes', async () => {
      const code = await otp.create('a@example.com', EMAIL);
      passSeconds(5 * 60);
      await expect(otp.verify('a@example.com', EMAIL, code)).rejects.toThrow(UnauthorizedException);
    });
  });
});
