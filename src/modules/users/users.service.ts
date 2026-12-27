import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { sanitizeProductForCustomer } from '../../common/utils/pricing.util';
import { EmailService, OtpService, OtpSmsService } from '../../common';
import { ConfigService } from '@nestjs/config';
import {
  SendEmailVerificationDto,
  VerifyEmailVerificationDto,
} from './dto/email-verification.dto';
import {
  SendMobileVerificationDto,
  VerifyMobileVerificationDto,
} from './dto/mobile-verification.dto';
import { OtpType } from '@prisma/client';

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly otpService: OtpService,
    @Optional() private readonly otpSmsService?: OtpSmsService,
    @Optional() private readonly configService?: ConfigService,
  ) {
    if (!this.otpSmsService) {
      this.otpSmsService = new OtpSmsService(this.configService || new ConfigService());
    }
  }

  async addRecentlyViewed(userId: string, productId: string) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, deletedAt: null },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    await this.prisma.recentlyViewed.upsert({
      where: {
        userId_productId: { userId, productId },
      },
      create: { userId, productId },
      update: { createdAt: new Date() },
    });

    // Enforce maximum 20 items per user by fetching only excess records if any
    const excessViews = await this.prisma.recentlyViewed.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      skip: 20,
      select: { id: true },
    });

    if (excessViews.length > 0) {
      const idsToDelete = excessViews.map((v) => v.id);
      await this.prisma.recentlyViewed.deleteMany({
        where: { id: { in: idsToDelete } },
      });
    }

    return {
      success: true,
      message: 'Product added to recently viewed list.',
    };
  }

  async getRecentlyViewed(userId: string) {
    const [user, views] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { isVip: true },
      }),
      this.prisma.recentlyViewed.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 20,
        include: {
          product: {
            select: {
              id: true,
              name: true,
              slug: true,
              price: true,
              discountPrice: true,
              vipPrice: true,
              rating: true,
              imageUrl: true,
              stock: true,
              status: true,
            },
          },
        },
      }),
    ]);

    const isVip = Boolean(user?.isVip);
    return {
      success: true,
      data: views
        .filter((v) => v.product !== null && v.product.status === 'ACTIVE')
        .map((v) => {
          return {
            ...sanitizeProductForCustomer(v.product, isVip),
            viewedAt: v.createdAt,
          };
        }),
    };
  }

  private maskEmail(email: string): string {
    const [local, domain] = email.split('@');
    if (!domain) return '***';
    const maskedLocal = local.length > 2 ? `${local[0]}***${local.slice(-1)}` : `${local[0]}***`;
    return `${maskedLocal}@${domain}`;
  }

  private maskPhone(phone: string): string {
    if (phone.length <= 4) return '***';
    return `${phone.slice(0, 3)}****${phone.slice(-4)}`;
  }

  /**
   * POST /users/email/send-verification
   */
  async sendEmailVerification(
    userId: string,
    dto: SendEmailVerificationDto,
  ) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const email = dto.email ? dto.email.trim().toLowerCase() : user.email;
    if (!email) {
      throw new BadRequestException(
        'Email address is required to send verification code',
      );
    }

    if (email !== user.email) {
      const emailTaken = await this.prisma.user.findFirst({
        where: { email, NOT: { id: userId } },
      });
      if (emailTaken) {
        throw new BadRequestException(
          'Email address is already in use by another account',
        );
      }
    }

    const otp = await this.otpService.create(email, OtpType.EMAIL);

    // Asynchronously send email in background (non-blocking for client)
    this.logger.log(`[EMAIL VERIFICATION OTP SENT] Dispatched to ${this.maskEmail(email)}`);
    void Promise.resolve(this.emailService.sendOtpEmail(email, otp)).catch((err) => {
      this.logger.error(`[EMAIL OTP BG ERROR] Failed to send email to ${email}: ${err?.message || err}`);
    });

    return {
      success: true,
      message: `Verification OTP sent successfully to ${email}`,
    };
  }

  /**
   * POST /users/email/verify
   */
  async verifyEmail(userId: string, dto: VerifyEmailVerificationDto) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const targetEmail = dto.email ? dto.email.trim().toLowerCase() : user.email;
    if (!targetEmail) {
      throw new BadRequestException(
        'Email address is required for verification',
      );
    }

    if (targetEmail !== user.email) {
      const emailTaken = await this.prisma.user.findFirst({
        where: { email: targetEmail, NOT: { id: userId } },
      });
      if (emailTaken) {
        throw new BadRequestException(
          'Email address is already in use by another account',
        );
      }
    }

    await this.otpService.verify(targetEmail, OtpType.EMAIL, dto.otp);

    const updatedUser = await this.prisma.user.update({
      where: { id: userId },
      data: {
        email: targetEmail,
        isEmailVerified: true,
      },
      select: {
        id: true,
        email: true,
        phone: true,
        name: true,
        isPhoneVerified: true,
        isEmailVerified: true,
        isProfileComplete: true,
      },
    });

    return {
      success: true,
      message: 'Email verified successfully.',
      user: updatedUser,
    };
  }

  /**
   * POST /users/mobile/send-verification
   */
  async sendMobileVerification(
    userId: string,
    dto: SendMobileVerificationDto,
  ) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const rawPhone = (dto.phone || user.phone)?.trim();
    if (!rawPhone) {
      throw new BadRequestException(
        'Phone number is required to send verification code',
      );
    }
    const phone = rawPhone.replace(/[\s-]/g, '');
    if (!phone) {
      throw new BadRequestException(
        'Phone number is required to send verification code',
      );
    }

    if (phone !== user.phone) {
      const phoneTaken = await this.prisma.user.findFirst({
        where: { phone, NOT: { id: userId } },
      });
      if (phoneTaken) {
        throw new BadRequestException(
          'Phone number is already in use by another account',
        );
      }
    }

    const otp = await this.otpService.create(phone, OtpType.SMS);

    // Asynchronously dispatch mobile SMS OTP in the background (non-blocking for client)
    this.logger.log(`[MOBILE VERIFICATION OTP SENT] Dispatched to ${this.maskPhone(phone)}`);
    void Promise.resolve(this.otpSmsService?.sendOtpSms(phone, otp)).catch((err) => {
      this.logger.error(`[OTP SMS BG ERROR] Failed to send SMS to ${phone}: ${err?.message || err}`);
    });

    return {
      success: true,
      message: `Mobile verification OTP sent successfully to ${phone}`,
    };
  }

  /**
   * POST /users/mobile/verify
   */
  async verifyMobile(userId: string, dto: VerifyMobileVerificationDto) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const rawTargetPhone = (dto.phone || user.phone)?.trim();
    if (!rawTargetPhone) {
      throw new BadRequestException('Phone number is required for verification');
    }
    const targetPhone = rawTargetPhone.replace(/[\s-]/g, '');
    if (!targetPhone) {
      throw new BadRequestException('Phone number is required for verification');
    }

    if (targetPhone !== user.phone) {
      const phoneTaken = await this.prisma.user.findFirst({
        where: { phone: targetPhone, NOT: { id: userId } },
      });
      if (phoneTaken) {
        throw new BadRequestException(
          'Phone number is already in use by another account',
        );
      }
    }

    await this.otpService.verify(targetPhone, OtpType.SMS, dto.otp);

    const updatedUser = await this.prisma.user.update({
      where: { id: userId },
      data: {
        phone: targetPhone,
        isPhoneVerified: true,
      },
      select: {
        id: true,
        email: true,
        phone: true,
        name: true,
        isPhoneVerified: true,
        isEmailVerified: true,
        isProfileComplete: true,
      },
    });

    return {
      success: true,
      message: 'Phone verified successfully.',
      user: updatedUser,
    };
  }
}
