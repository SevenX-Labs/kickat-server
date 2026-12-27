import {
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OtpType } from '@prisma/client';
import * as crypto from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { generateOtp } from '../utils/otp.util';
import { tooManyRequests } from '../utils/too-many-requests.util';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Codes that one phone number or email address may be sent, over all pages of the site */
export const OTP_SEND_LIMITS = [
  { max: 1, windowMs: MINUTE },
  { max: 5, windowMs: HOUR },
  { max: 10, windowMs: DAY },
];
export const OTP_MAX_GUESSES = 5;
const OTP_VALID_MS = 5 * MINUTE;
/** The send limits count these records, so they must outlive the longest limit */
export const OTP_RECORD_KEEP_MS = DAY + HOUR;

/** Milliseconds until another code may be sent. `sentAt` is newest first. */
function waitBeforeSend(sentAt: Date[], now: number): number {
  return Math.max(
    0,
    ...OTP_SEND_LIMITS.map(({ max, windowMs }) =>
      sentAt.length < max ? 0 : sentAt[max - 1].getTime() + windowMs - now,
    ),
  );
}

/** The same phone number is written with and without +91. Both must share one limit. */
function spellingsOf(identifier: string): string[] {
  const phone = /^(?:\+91)?([6-9]\d{9})$/.exec(identifier)?.[1];
  return phone ? [phone, `+91${phone}`] : [identifier];
}

/**
 * Creates and checks one-time codes. All limits per phone or email are kept in the database,
 * so they also hold while Redis is down, after a restart and for requests sent all at once.
 */
@Injectable()
export class OtpService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
  ) {}

  private hash(code: string): string {
    const pepper =
      this.configService.get<string>('JWT_ACCESS_SECRET') ||
      process.env.JWT_ACCESS_SECRET ||
      'kickat_otp_secure_pepper_2026';
    return crypto.createHmac('sha256', pepper).update(code).digest('hex');
  }

  /** Returns a new code to send, or throws a 429 that says how long to wait. */
  async create(identifier: string, type: OtpType): Promise<string> {
    const spellings = spellingsOf(identifier);
    const code = generateOtp();

    await this.prisma.$transaction(async (tx) => {
      // Requests sent at the same moment would otherwise all see the same count
      const [{ locked }] = await tx.$queryRaw<{ locked: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${`otp:${type}:${spellings[0]}`}, 0)) AS locked`;
      if (!locked) throw tooManyRequests(OTP_SEND_LIMITS[0].windowMs / SECOND);

      const now = Date.now();
      const sameTarget = { identifier: { in: spellings }, type };
      const sent = await tx.otpLog.findMany({
        where: { ...sameTarget, createdAt: { gt: new Date(now - DAY) } },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      const waitMs = waitBeforeSend(sent.map(({ createdAt }) => createdAt), now);
      if (waitMs > 0) {
        throw tooManyRequests(
          waitMs / SECOND,
          waitMs > MINUTE ? 'You have asked for too many codes.' : '',
        );
      }

      // Only the newest code works
      await tx.otpLog.updateMany({ where: { ...sameTarget, isUsed: false }, data: { isUsed: true } });
      await tx.otpLog.create({
        data: {
          identifier,
          type,
          otpHash: this.hash(code),
          createdAt: new Date(now),
          expiresAt: new Date(now + OTP_VALID_MS),
        },
      });
    });
    return code;
  }

  /** Uses up the code. Throws if it is wrong, expired, already used, or was guessed too often. */
  async verify(identifier: string, type: OtpType, code: string): Promise<void> {
    const otp = await this.prisma.otpLog.findFirst({
      where: {
        identifier: { in: spellingsOf(identifier) },
        type,
        isUsed: false,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!otp) throw new UnauthorizedException('Wrong or expired OTP');

    // Counted before the check and in one step, so many guesses at once cannot get past the limit
    const guess = await this.prisma.otpLog.updateMany({
      where: { id: otp.id, isUsed: false, attempts: { lt: OTP_MAX_GUESSES } },
      data: { attempts: { increment: 1 } },
    });
    if (guess.count === 0) {
      throw new HttpException(
        'Too many wrong codes. Please request a new OTP.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (!crypto.timingSafeEqual(Buffer.from(this.hash(code)), Buffer.from(otp.otpHash))) {
      throw new UnauthorizedException('Wrong or expired OTP');
    }

    const use = await this.prisma.otpLog.updateMany({
      where: { id: otp.id, isUsed: false },
      data: { isUsed: true },
    });
    if (use.count === 0) throw new UnauthorizedException('Wrong or expired OTP');
  }

  async deleteOldRecords(): Promise<number> {
    const { count } = await this.prisma.otpLog.deleteMany({
      where: { createdAt: { lt: new Date(Date.now() - OTP_RECORD_KEEP_MS) } },
    });
    return count;
  }
}
