import {
  Injectable,
  BadRequestException,
  UnauthorizedException,
  HttpException,
  HttpStatus,
  Logger,
  Optional,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { SendOtpDto } from './dto/send-otp.dto';
import { VerifyOtpDto } from './dto/verify-otp.dto';
import { SendEmailOtpDto } from './dto/send-email-otp.dto';
import { VerifyEmailOtpDto } from './dto/verify-email-otp.dto';
import { GoogleAuthDto } from './dto/google-auth.dto';
import { LogoutAllDto } from './dto/logout-all.dto';
import { OtpType, User } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { generateOtp } from '../../common/utils/otp.util';
import { Cron, CronExpression } from '@nestjs/schedule';
import { OAuth2Client } from 'google-auth-library';
import { Response } from 'express';
import { EmailService, OtpCacheService, OtpSmsService } from '../../common';

const REFRESH_ROTATION_GRACE_MS = 10_000;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly emailService: EmailService,
    private readonly otpCacheService: OtpCacheService,
    @Optional() private readonly otpSmsService?: OtpSmsService,
  ) {
    if (!this.otpSmsService) {
      this.otpSmsService = new OtpSmsService(this.configService);
    }
  }

  /**
   * Helper to hash tokens
   */
  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  /**
   * Fast, constant-time HMAC-SHA256 OTP hashing with pepper.
   * Eliminates 70-130ms bcrypt CPU thread-pool blocking while preserving
   * cryptographic resistance against rainbow tables.
   */
  private hashOtp(otp: string): string {
    const pepper =
      this.configService.get<string>('JWT_ACCESS_SECRET') ||
      process.env.JWT_ACCESS_SECRET ||
      'kickat_otp_secure_pepper_2026';
    return crypto.createHmac('sha256', pepper).update(otp).digest('hex');
  }

  /**
   * Verifies an OTP against a stored hash.
   * Supports instant constant-time HMAC-SHA256 and gracefully falls back to bcrypt
   * for existing in-flight OTPs or legacy test records.
   */
  private async verifyOtpHash(inputOtp: string, storedHash: string): Promise<boolean> {
    if (!storedHash || !inputOtp) return false;

    // Fast constant-time HMAC-SHA256 comparison for 64-character hex digests
    if (storedHash.length === 64 && !storedHash.startsWith('$2')) {
      const computed = this.hashOtp(inputOtp);
      return crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(storedHash));
    }

    // Graceful fallback to bcrypt for 60-character hashes ($2a$, $2b$) and legacy test mocks
    return bcrypt.compare(inputOtp, storedHash);
  }

  /**
   * POST /auth/otp/send (Mobile SMS OTP)
   */
  async sendOtp(dto: SendOtpDto) {
    const phone = dto.phone?.trim();

    if (!phone) {
      throw new BadRequestException('phone is required');
    }

    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);

    // 1 & 2. Concurrently check cooldown and hourly rate limit (sub-5ms)
    const [isCooldown, recentOtpCount] = await Promise.all([
      this.otpCacheService.isCooldownActive(phone, 'phone'),
      this.prisma.otpLog.count({
        where: {
          identifier: phone,
          createdAt: { gte: oneHourAgo },
        },
      }),
    ]);

    if (isCooldown) {
      throw new HttpException(
        'Please wait 60 seconds before requesting another OTP',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (recentOtpCount >= 5) {
      throw new HttpException(
        'Rate limit exceeded — max 5 per hour per identifier',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // 3. Generate 6-digit OTP with instant HMAC-SHA256 hashing (<0.01ms vs 130ms bcrypt)
    const otp = generateOtp();
    const otpHash = this.hashOtp(otp);
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minute expiry

    // 4. Concurrently persist OTP and activate 60-second cooldown
    await Promise.all([
      this.prisma.otpLog.create({
        data: {
          identifier: phone,
          otpHash,
          type: OtpType.SMS,
          expiresAt,
        },
      }),
      this.otpCacheService.setCooldown(phone, 'phone', 60 * 1000),
    ]);

    // 5. Asynchronously dispatch mobile SMS OTP in the background (non-blocking for client)
    this.logger.log(`[MOBILE OTP SENT] To: ${phone} | OTP: ${otp}`);
    void Promise.resolve(this.otpSmsService?.sendOtpSms(phone, otp)).catch((err) => {
      this.logger.error(`[OTP SMS BG ERROR] Failed to send SMS to ${phone}: ${err?.message || err}`);
    });

    return {
      success: true,
      message: `OTP sent successfully to ${phone}`,
    };
  }

  /**
   * POST /auth/otp/verify (Mobile SMS OTP Verification)
   */
  async verifyOtp(dto: VerifyOtpDto, res: Response) {
    const targetIdentifier = (dto.phone || dto.identifier)?.trim();
    if (!targetIdentifier) {
      throw new BadRequestException('phone or identifier is required');
    }

    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);

    // 1 & 2. Concurrently check hourly attempts & fetch latest active OTP in parallel
    const [attemptsCount, latestOtp] = await Promise.all([
      this.prisma.otpLog.aggregate({
        where: {
          identifier: targetIdentifier,
          createdAt: { gte: oneHourAgo },
        },
        _sum: { attempts: true },
      }),
      this.prisma.otpLog.findFirst({
        where: {
          identifier: targetIdentifier,
          type: OtpType.SMS,
          isUsed: false,
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    const totalAttempts = attemptsCount._sum.attempts || 0;
    if (totalAttempts >= 5) {
      throw new HttpException(
        'Too many attempts — max 5 per hour',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (!latestOtp || latestOtp.expiresAt < new Date()) {
      throw new UnauthorizedException('Wrong or expired OTP');
    }

    // 3. Check per-OTP attempt limit (max 5 attempts per individual OTP)
    const cachedAttempts = await this.otpCacheService.getOtpAttempts(latestOtp.id);
    if (latestOtp.attempts >= 5 || cachedAttempts >= 5) {
      await this.prisma.otpLog.update({
        where: { id: latestOtp.id },
        data: { isUsed: true },
      });
      throw new HttpException(
        'Maximum verification attempts exceeded for this OTP. Please request a new OTP.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // 4. Verify OTP using instant constant-time HMAC comparison (with bcrypt backward compatibility)
    const isMatch = await this.verifyOtpHash(dto.otp, latestOtp.otpHash);

    if (!isMatch) {
      const [updatedAttempts] = await Promise.all([
        this.otpCacheService.incrementOtpAttempts(latestOtp.id),
        this.prisma.otpLog.update({
          where: { id: latestOtp.id },
          data: { attempts: { increment: 1 } },
        }),
      ]);

      if (updatedAttempts >= 5 || latestOtp.attempts + 1 >= 5) {
        await this.prisma.otpLog.update({
          where: { id: latestOtp.id },
          data: { isUsed: true },
        });
        throw new HttpException(
          'Maximum verification attempts exceeded for this OTP. Please request a new OTP.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      throw new UnauthorizedException('Wrong or expired OTP');
    }

    // 5. Successful verification: Invalidate OTP immediately and clear cache attempts concurrently
    await Promise.all([
      this.prisma.otpLog.update({
        where: { id: latestOtp.id },
        data: { isUsed: true },
      }),
      this.otpCacheService.clearOtpAttempts(latestOtp.id),
    ]);

    // 6. Check if user already exists
    let user = await this.prisma.user.findFirst({
      where: { phone: targetIdentifier },
    });

    let isNewUser = false;

    if (user) {
      user = await this.prisma.user.update({
        where: { id: user.id },
        data: { isPhoneVerified: true },
      });
    } else {
      isNewUser = true;
      user = await this.prisma.user.create({
        data: { phone: targetIdentifier, isPhoneVerified: true },
      });
    }

    return this.generateTokensAndRespond(user, res, undefined, isNewUser);
  }

  /**
   * POST /auth/email-otp/send (Send 6-digit OTP to Email)
   */
  async sendEmailOtp(dto: SendEmailOtpDto) {
    const email = dto.email.trim().toLowerCase();
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);

    // 1 & 2. Concurrently check cooldown and hourly rate limit (sub-5ms)
    const [isCooldown, recentOtpCount] = await Promise.all([
      this.otpCacheService.isCooldownActive(email, 'email'),
      this.prisma.otpLog.count({
        where: {
          identifier: email,
          type: OtpType.EMAIL,
          createdAt: { gte: oneHourAgo },
        },
      }),
    ]);

    if (isCooldown) {
      throw new HttpException(
        'Please wait 60 seconds before requesting another OTP',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (recentOtpCount >= 5) {
      throw new HttpException(
        'Rate limit exceeded — max 5 OTP requests per hour per email',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // 3. Generate 6-digit OTP with instant HMAC-SHA256 hashing (<0.01ms vs 130ms bcrypt)
    const otp = generateOtp();
    const otpHash = this.hashOtp(otp);
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minute expiry

    // 4. Concurrently persist OTP and activate 60-second cooldown
    await Promise.all([
      this.prisma.otpLog.create({
        data: {
          identifier: email,
          otpHash,
          type: OtpType.EMAIL,
          expiresAt,
        },
      }),
      this.otpCacheService.setCooldown(email, 'email', 60 * 1000),
    ]);

    // 5. Asynchronously send email in background (non-blocking for client)
    void Promise.resolve(this.emailService.sendOtpEmail(email, otp)).catch((err) => {
      this.logger.error(`[EMAIL OTP BG ERROR] Failed to send email to ${email}: ${err?.message || err}`);
    });

    return {
      success: true,
      message: `OTP sent successfully to ${email}`,
    };
  }

  /**
   * POST /auth/email-otp/verify (Verify Email OTP)
   */
  async verifyEmailOtp(dto: VerifyEmailOtpDto, res: Response, currentUser?: any) {
    const email = dto.email.trim().toLowerCase();
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);

    // 1 & 2. Concurrently check hourly attempts & fetch latest active OTP in parallel
    const [attemptsCount, latestOtp] = await Promise.all([
      this.prisma.otpLog.aggregate({
        where: {
          identifier: email,
          type: OtpType.EMAIL,
          createdAt: { gte: oneHourAgo },
        },
        _sum: { attempts: true },
      }),
      this.prisma.otpLog.findFirst({
        where: {
          identifier: email,
          type: OtpType.EMAIL,
          isUsed: false,
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    const totalAttempts = attemptsCount._sum.attempts || 0;
    if (totalAttempts >= 5) {
      throw new HttpException(
        'Too many attempts — max 5 per hour',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (!latestOtp || latestOtp.expiresAt < new Date()) {
      throw new UnauthorizedException('Wrong or expired OTP');
    }

    // 3. Check per-OTP attempt limit (max 5 attempts per individual OTP)
    const cachedAttempts = await this.otpCacheService.getOtpAttempts(latestOtp.id);
    if (latestOtp.attempts >= 5 || cachedAttempts >= 5) {
      await this.prisma.otpLog.update({
        where: { id: latestOtp.id },
        data: { isUsed: true },
      });
      throw new HttpException(
        'Maximum verification attempts exceeded for this OTP. Please request a new OTP.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // 4. Verify OTP using instant constant-time HMAC comparison (with bcrypt backward compatibility)
    const isMatch = await this.verifyOtpHash(dto.otp, latestOtp.otpHash);

    if (!isMatch) {
      const [updatedAttempts] = await Promise.all([
        this.otpCacheService.incrementOtpAttempts(latestOtp.id),
        this.prisma.otpLog.update({
          where: { id: latestOtp.id },
          data: { attempts: { increment: 1 } },
        }),
      ]);

      if (updatedAttempts >= 5 || latestOtp.attempts + 1 >= 5) {
        await this.prisma.otpLog.update({
          where: { id: latestOtp.id },
          data: { isUsed: true },
        });
        throw new HttpException(
          'Maximum verification attempts exceeded for this OTP. Please request a new OTP.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      throw new UnauthorizedException('Wrong or expired OTP');
    }

    // 5. Successful verification: Invalidate OTP immediately and clear cache attempts concurrently
    await Promise.all([
      this.prisma.otpLog.update({
        where: { id: latestOtp.id },
        data: { isUsed: true },
      }),
      this.otpCacheService.clearOtpAttempts(latestOtp.id),
    ]);

    // Case 1: Logged-in user linking/verifying their email
    if (currentUser?.id) {
      const emailTaken = await this.prisma.user.findFirst({
        where: { email, NOT: { id: currentUser.id } },
      });
      if (emailTaken) {
        throw new BadRequestException(
          'Email address is already in use by another account',
        );
      }

      const updatedUser = await this.prisma.user.update({
        where: { id: currentUser.id },
        data: {
          email,
          isEmailVerified: true,
        },
      });
      return {
        success: true,
        message: 'Email verified successfully',
        user: {
          id: updatedUser.id,
          email: updatedUser.email,
          isEmailVerified: updatedUser.isEmailVerified,
          isPhoneVerified: updatedUser.isPhoneVerified,
        },
      };
    }

    // Case 2: Direct authentication / sign up via Email OTP
    let user = await this.prisma.user.findFirst({
      where: { email },
    });

    let isNewUser = false;
    if (!user) {
      isNewUser = true;
      user = await this.prisma.user.create({
        data: {
          email,
          isEmailVerified: true,
        },
      });
    } else {
      user = await this.prisma.user.update({
        where: { id: user.id },
        data: { isEmailVerified: true },
      });
    }

    return this.generateTokensAndRespond(user, res, undefined, isNewUser);
  }

  private readonly googleAuthIpMap = new Map<string, { count: number; resetAt: number }>();

  getGoogleLoginUrl(): string {
    const clientId = this.configService.get<string>('GOOGLE_CLIENT_ID');
    const redirectUri =
      this.configService.get<string>('GOOGLE_CALLBACK_URL') ||
      (process.env.NODE_ENV === 'production'
        ? 'https://api.kickat.in/api/v1/auth/callback/google'
        : 'http://localhost:3000/api/v1/auth/callback/google');
    const scope = encodeURIComponent('openid email profile');
    return `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${scope}&access_type=offline&prompt=consent`;
  }

  /**
   * POST /auth/google (Gmail Login)
   */
  async googleAuth(dto: GoogleAuthDto, req: any, res: Response) {
    const clientIp =
      req?.ip || req?.headers?.['x-forwarded-for'] || req?.socket?.remoteAddress || 'unknown-ip';
    const now = Date.now();
    const windowMs = 60 * 60 * 1000; // 1 hour

    const rateRecord = this.googleAuthIpMap.get(clientIp);
    if (rateRecord) {
      if (now < rateRecord.resetAt) {
        if (rateRecord.count >= 10) {
          throw new HttpException(
            'Rate limit exceeded — max 10 Google auth requests per hour per IP',
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
        rateRecord.count++;
      } else {
        this.googleAuthIpMap.set(clientIp, { count: 1, resetAt: now + windowMs });
      }
    } else {
      this.googleAuthIpMap.set(clientIp, { count: 1, resetAt: now + windowMs });
    }

    const clientId = this.configService.get<string>('GOOGLE_CLIENT_ID');
    const clientSecret = this.configService.get<string>('GOOGLE_CLIENT_SECRET');

    if (!clientId || !clientSecret) {
      throw new BadRequestException('Google OAuth client environment variables not configured');
    }

    try {
      const redirectUri =
        dto.redirectUri ||
        this.configService.get<string>('GOOGLE_CALLBACK_URL') ||
        'http://localhost:3000/api/v1/auth/callback/google';
      const client = new OAuth2Client(clientId, clientSecret, redirectUri);
      let idToken = dto.code;
      if (dto.code.startsWith('4/') || !dto.code.includes('.')) {
        const { tokens } = await client.getToken(dto.code);
        if (!tokens.id_token) {
          throw new UnauthorizedException('Google verification failed, invalid code or id_token');
        }
        idToken = tokens.id_token;
      }

      const ticket = await client.verifyIdToken({
        idToken,
        audience: clientId,
      });

      const payload = ticket.getPayload();
      if (!payload || !payload.email || !payload.email_verified) {
        throw new UnauthorizedException('Google verification failed, email not verified');
      }

      let user = await this.prisma.user.findFirst({
        where: {
          OR: [{ googleId: payload.sub }, { email: payload.email }],
        },
      });

      let isNewUser = false;

      if (user) {
        user = await this.prisma.user.update({
          where: { id: user.id },
          data: {
            googleId: payload.sub,
            name: user.name || payload.name,
            isEmailVerified: true,
          },
        });
      } else {
        isNewUser = true;
        user = await this.prisma.user.create({
          data: {
            email: payload.email,
            googleId: payload.sub,
            name: payload.name,
            isEmailVerified: true,
          },
        });
      }

      return this.generateTokensAndRespond(user, res, undefined, isNewUser);
    } catch (error) {
      this.logger.error(`Google Auth Error: ${error?.message || error}`);
      if (error instanceof UnauthorizedException || error instanceof BadRequestException) {
        throw error;
      }
      throw new UnauthorizedException('Google verification failed, email not verified');
    }
  }

  /**
   * POST /auth/refresh
   */

  private getCookieOptions(maxAge?: number) {
    const isProd = process.env.NODE_ENV === 'production';
    const cookieDomain =
      this.configService.get<string>('COOKIE_DOMAIN') ||
      (isProd ? '.kickat.in' : undefined);
    return {
      httpOnly: true,
      secure: isProd,
      // kickat.in and api.kickat.in are same-site, so Lax still reaches the API
      // from the storefront while keeping the cookie off cross-site requests.
      sameSite: 'lax' as const,
      path: '/',
      ...(cookieDomain ? { domain: cookieDomain } : {}),
      ...(maxAge ? { maxAge } : {}),
    };
  }

  async refreshToken(refreshTokenString: string | undefined, res: Response) {
    if (!refreshTokenString) {
      throw new UnauthorizedException('Missing, invalid, or reused refresh token');
    }

    try {
      const payload = this.jwtService.verify(refreshTokenString, {
        secret:
          this.configService.get<string>('JWT_REFRESH_SECRET') || 'default-refresh-secret',
      });

      const tokenHash = this.hashToken(refreshTokenString);
      const tokenRecord = await this.prisma.refreshToken.findUnique({
        where: { tokenHash },
      });

      if (!tokenRecord) {
        throw new UnauthorizedException('Missing, invalid, or reused refresh token');
      }

      if (tokenRecord.isRevoked && !(await this.isWithinRotationGrace(tokenRecord))) {
        await this.prisma.refreshToken.updateMany({
          where: { familyId: tokenRecord.familyId },
          data: { isRevoked: true },
        });
        res.clearCookie('refreshToken', this.getCookieOptions());
        throw new UnauthorizedException('Missing, invalid, or reused refresh token');
      }

      await this.prisma.refreshToken.update({
        where: { id: tokenRecord.id },
        data: { isRevoked: true },
      });

      const user = await this.prisma.user.findUnique({
        where: { id: payload.sub },
      });

      if (!user) {
        throw new UnauthorizedException('User not found');
      }

      return this.generateTokensAndRespond(user, res, tokenRecord.familyId);
    } catch (error) {
      const isInvalidToken =
        error instanceof UnauthorizedException ||
        ['JsonWebTokenError', 'TokenExpiredError', 'NotBeforeError'].includes(error?.name);
      if (!isInvalidToken) {
        // A database blip must not sign the customer out.
        throw error;
      }
      res.clearCookie('refreshToken', this.getCookieOptions());
      throw new UnauthorizedException('Missing, invalid, or reused refresh token');
    }
  }

  /**
   * The storefront refreshes on every page load, so two tabs, or a reload that
   * aborts the previous response, can legitimately present a token that was
   * rotated moments ago. Accept that for a few seconds, provided the family is
   * still live; anything later is treated as reuse of a stolen token.
   *
   * The first token issued after this one marks when it was rotated.
   */
  private async isWithinRotationGrace(token: {
    familyId: string;
    createdAt: Date;
  }): Promise<boolean> {
    const [successor, activeToken] = await Promise.all([
      this.prisma.refreshToken.findFirst({
        where: { familyId: token.familyId, createdAt: { gt: token.createdAt } },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.refreshToken.findFirst({
        where: { familyId: token.familyId, isRevoked: false },
      }),
    ]);

    return Boolean(
      successor &&
        activeToken &&
        Date.now() - successor.createdAt.getTime() <= REFRESH_ROTATION_GRACE_MS,
    );
  }

  /**
   * POST /auth/logout
   */
  async logout(user: User, refreshTokenString: string | undefined, res: Response) {
    if (refreshTokenString) {
      const tokenHash = this.hashToken(refreshTokenString);
      const tokenRecord = await this.prisma.refreshToken.findUnique({
        where: { tokenHash },
      });
      // Revoke the whole family: a rotation inside the grace window can leave
      // more than one live token for this session.
      if (tokenRecord) {
        await this.prisma.refreshToken.updateMany({
          where: { familyId: tokenRecord.familyId },
          data: { isRevoked: true },
        });
      }
    }

    res.clearCookie('refreshToken', this.getCookieOptions());
    return {
      success: true,
      message: 'Logged out successfully',
    };
  }

  /**
   * POST /auth/logout-all
   */
  async logoutAll(user: User, dto: LogoutAllDto, res: Response) {
    if (user.password) {
      if (!dto?.password) {
        throw new BadRequestException('Password required for logout-all');
      }
      const isPasswordValid = await bcrypt.compare(dto.password, user.password);
      if (!isPasswordValid) {
        throw new UnauthorizedException('Wrong password');
      }
    }

    await this.prisma.refreshToken.updateMany({
      where: { userId: user.id },
      data: { isRevoked: true },
    });

    res.clearCookie('refreshToken', this.getCookieOptions());

    return {
      success: true,
      message: 'Logged out from all devices successfully',
    };
  }

  /**
   * Helper to parse JWT duration string (e.g. '30d', '60d', '7d', '24h', '15m') into milliseconds.
   * Enforces a minimum specified threshold (default 30 days = 2,592,000,000 ms).
   */
  private parseDurationToMs(
    durationStr: string,
    minDays: number = 30,
  ): { ms: number; durationStr: string } {
    const minMs = minDays * 24 * 60 * 60 * 1000;
    let ms = minMs;
    let effectiveDurationStr = durationStr;

    if (durationStr) {
      const match = durationStr.trim().match(/^(\d+)([smhdvw])?$/i);
      if (match) {
        const val = parseInt(match[1], 10);
        const unit = (match[2] || 'd').toLowerCase();
        switch (unit) {
          case 's':
            ms = val * 1000;
            break;
          case 'm':
            ms = val * 60 * 1000;
            break;
          case 'h':
            ms = val * 60 * 60 * 1000;
            break;
          case 'd':
            ms = val * 24 * 60 * 60 * 1000;
            break;
          case 'w':
            ms = val * 7 * 24 * 60 * 60 * 1000;
            break;
        }
      }
    }

    if (ms < minMs) {
      ms = minMs;
      effectiveDurationStr = minDays + "d";
    }

    return { ms, durationStr: effectiveDurationStr };
  }

  private async generateTokensAndRespond(
    user: User,
    res: Response,
    familyIdInput?: string,
    isNewUser: boolean = false,
  ) {
    const payload = {
      sub: user.id,
      email: user.email,
      phone: user.phone,
    };

    const accessTokenSecret =
      this.configService.get<string>('JWT_ACCESS_SECRET') || 'default-access-secret';
    const refreshTokenSecret =
      this.configService.get<string>('JWT_REFRESH_SECRET') || 'default-refresh-secret';

    const accessTokenExpiresIn =
      this.configService.get<string>('JWT_ACCESS_EXPIRES_IN') || '15m';
    const rawRefreshTokenExpiresIn =
      this.configService.get<string>('JWT_REFRESH_EXPIRES_IN') || '30d';

    // Enforce at least 30 days login limit for customer sessions
    const { ms: refreshTokenMs, durationStr: refreshTokenExpiresIn } =
      this.parseDurationToMs(rawRefreshTokenExpiresIn, 30);

    const accessToken = this.jwtService.sign(payload, {
      secret: accessTokenSecret,
      expiresIn: accessTokenExpiresIn as any,
    });

    const familyId = familyIdInput || crypto.randomUUID();
    const refreshToken = this.jwtService.sign(
      { sub: user.id, familyId },
      {
        secret: refreshTokenSecret,
        expiresIn: refreshTokenExpiresIn as any,
        // Two tabs opened in the same second would otherwise get the same token, and an error
        jwtid: crypto.randomUUID(),
      },
    );

    const tokenHash = this.hashToken(refreshToken);
    const expiresAt = new Date(Date.now() + refreshTokenMs);

    await this.prisma.refreshToken.create({
      data: {
        tokenHash,
        userId: user.id,
        familyId,
        expiresAt,
      },
    });

    // Set refresh token in HttpOnly cookie with rolling 30-day maxAge
    res.cookie('refreshToken', refreshToken, this.getCookieOptions(refreshTokenMs));

    return {
      success: true,
      accessToken,
      isNewUser,
      user: {
        id: user.id,
        email: user.email,
        phone: user.phone,
        name: user.name,
        isNewUser,
        profileCompleted: user.isProfileComplete,
        isProfileComplete: user.isProfileComplete,
        isEmailVerified: user.isEmailVerified,
        isPhoneVerified: user.isPhoneVerified,
        isVip: user.isVip,
        vipSince: user.vipSince,
      },
    };
  }

  /**
   * Scheduled job to purge expired or already used OTP logs every hour
   */
  @Cron(CronExpression.EVERY_HOUR)
  async cleanupExpiredOtpLogs() {
    try {
      const result = await this.prisma.otpLog.deleteMany({
        where: {
          OR: [{ expiresAt: { lt: new Date() } }, { isUsed: true }],
        },
      });
      this.logger.log(`[OTP CLEANUP] Purged ${result.count} expired/used OTP records.`);
      return result;
    } catch (error) {
      this.logger.error(`[OTP CLEANUP ERROR] Failed to purge OTP records: ${error?.message || error}`);
    }
  }
}
