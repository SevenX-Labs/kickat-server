import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/services/audit.service';
import { SiteRefreshService } from '../../common/services/site-refresh.service';
import {
  allocateCouponDiscountAcrossItems,
  buildCouponLabelText,
  buildQualifyingOrderWhere,
  computeCouponStatus,
  evaluateCouponEligibility,
  formatRupeesCompact,
  normalizeCouponCode,
  normalizePhoneDigits,
  numericCouponValue,
  paiseToRupees,
  parseIstDateInput,
  rupeesToPaise,
  selectBestAutoApplyCoupon,
} from './coupons-rules.util';
import {
  AdminCouponsQueryDto,
  CreateCouponDto,
  ToggleCouponDto,
  UpdateCouponDto,
} from './dto/coupons.dto';

export interface CustomerCouponSummary {
  id: string;
  code: string;
  title: string;
  label: string;
  type: 'PERCENT' | 'FIXED';
  value: number;
  maxDiscountRupees: number | null;
  minOrderRupees: number;
  audience: 'EVERYONE' | 'FIRST_ORDER';
  autoApply: boolean;
  startsAt: string | null;
  endsAt: string | null;
  eligible: boolean;
  reasonCode: string | null;
  reasonMessage: string | null;
  discountPaise: number;
  discountRupees: number;
}

export interface AppliedCouponReservation {
  couponId: string;
  code: string;
  type: 'PERCENT' | 'FIXED';
  value: number;
  maxDiscountPaise: number | null;
  discountPaise: number;
  discountRupees: number;
  orderAmountPaise: number;
  autoApplied: boolean;
  title: string;
  label: string;
}

const CODE_PATTERN = /^[A-Z0-9_-]{3,40}$/;

function assertCouponPermission(admin?: { permissions?: string[] }) {
  const perms = admin?.permissions;
  if (!perms || perms.length === 0) return;
  const allowed = perms.some((p) => {
    const up = String(p).toUpperCase();
    return up === 'ALL' || up === 'COUPONS' || up === 'MARKETING';
  });
  if (!allowed) {
    throw new ForbiddenException('You do not have permission to manage coupons.');
  }
}

@Injectable()
export class CouponsService {
  private readonly logger = new Logger(CouponsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    @Optional() private readonly siteRefresh?: SiteRefreshService,
  ) {}

  private serializeCouponForPublic(
    coupon: any,
    evaluation: ReturnType<typeof evaluateCouponEligibility>,
  ): CustomerCouponSummary {
    return {
      id: coupon.id,
      code: coupon.code,
      title: coupon.title,
      label: buildCouponLabelText(coupon),
      type: coupon.type === 'FIXED' ? 'FIXED' : 'PERCENT',
      value: numericCouponValue(coupon.value),
      maxDiscountRupees:
        coupon.maxDiscountPaise !== null && coupon.maxDiscountPaise !== undefined
          ? paiseToRupees(coupon.maxDiscountPaise)
          : null,
      minOrderRupees: paiseToRupees(coupon.minOrderPaise || 0),
      audience: coupon.audience === 'FIRST_ORDER' ? 'FIRST_ORDER' : 'EVERYONE',
      autoApply: Boolean(coupon.autoApply),
      startsAt: coupon.startsAt ? new Date(coupon.startsAt).toISOString() : null,
      endsAt: coupon.endsAt ? new Date(coupon.endsAt).toISOString() : null,
      eligible: evaluation.eligible,
      reasonCode: evaluation.reasonCode,
      reasonMessage: evaluation.reasonMessage,
      discountPaise: evaluation.discountPaise,
      discountRupees: evaluation.discountRupees,
    };
  }

  private serializeCouponForAdmin(coupon: any, stats?: { totalDiscountPaise: number; orderCount: number; activeReservations: number; releasedCount: number }) {
    const now = new Date();
    const val = numericCouponValue(coupon.value);
    const maxRs =
      coupon.maxDiscountPaise !== null && coupon.maxDiscountPaise !== undefined
        ? paiseToRupees(coupon.maxDiscountPaise)
        : null;
    return {
      id: coupon.id,
      code: coupon.code,
      title: coupon.title,
      label: buildCouponLabelText(coupon),
      type: coupon.type === 'FIXED' ? 'FIXED' : 'PERCENT',
      value: val,
      maxDiscountRupees: maxRs,
      minOrderRupees: paiseToRupees(coupon.minOrderPaise || 0),
      audience: coupon.audience === 'FIRST_ORDER' ? 'FIRST_ORDER' : 'EVERYONE',
      autoApply: Boolean(coupon.autoApply),
      perCustomerLimit: coupon.perCustomerLimit ?? null,
      totalUsageLimit: coupon.totalUsageLimit ?? null,
      usedCount: Number(coupon.usedCount || 0),
      startsAt: coupon.startsAt ? new Date(coupon.startsAt).toISOString() : null,
      endsAt: coupon.endsAt ? new Date(coupon.endsAt).toISOString() : null,
      showInList: Boolean(coupon.showInList),
      isActive: Boolean(coupon.isActive),
      isArchived: Boolean(coupon.isArchived),
      status: computeCouponStatus(coupon, now),
      missingMaxDiscountWarning: coupon.type === 'PERCENT' && maxRs === null,
      totalDiscountRupees: paiseToRupees(stats?.totalDiscountPaise ?? 0),
      orderCount: stats?.orderCount ?? 0,
      activeReservations: stats?.activeReservations ?? 0,
      releasedCount: stats?.releasedCount ?? 0,
      createdAt: coupon.createdAt ? new Date(coupon.createdAt).toISOString() : null,
      updatedAt: coupon.updatedAt ? new Date(coupon.updatedAt).toISOString() : null,
    };
  }

  private async getUserPhoneContext(
    db: Prisma.TransactionClient | PrismaService,
    userId: string,
  ): Promise<{ phoneNormalized: string | null; matchingUserIds: string[] }> {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { id: true, phone: true, isPhoneVerified: true },
    });
    const phoneNormalized =
      user?.isPhoneVerified ? normalizePhoneDigits(user.phone) : null;

    if (!phoneNormalized) {
      return { phoneNormalized: null, matchingUserIds: [userId] };
    }

    const candidates = await db.user.findMany({
      where: {
        isPhoneVerified: true,
        phone: { endsWith: phoneNormalized },
      },
      select: { id: true, phone: true },
    });

    const ids = new Set<string>([userId]);
    for (const c of candidates) {
      if (normalizePhoneDigits(c.phone) === phoneNormalized) {
        ids.add(c.id);
      }
    }
    return { phoneNormalized, matchingUserIds: [...ids] };
  }

  private async isFirstOrderEligible(
    db: Prisma.TransactionClient | PrismaService,
    userId: string,
    phoneCtx: { phoneNormalized: string | null; matchingUserIds: string[] },
    excludeOrderId?: string,
  ): Promise<boolean> {
    const qualifyingWhere: any = {
      userId: { in: phoneCtx.matchingUserIds },
      ...buildQualifyingOrderWhere(),
      ...(excludeOrderId ? { id: { not: excludeOrderId } } : {}),
    };

    const existingOrder = await db.order.findFirst({
      where: qualifyingWhere,
      select: { id: true },
    });
    if (existingOrder) return false;

    // Also block concurrent/in-flight reservations on any FIRST_ORDER coupon
    // for the same account or verified phone.
    if (typeof (db as any).couponRedemption?.findFirst === 'function') {
      const orClauses: any[] = [{ userId: { in: phoneCtx.matchingUserIds } }];
      if (phoneCtx.phoneNormalized) {
        orClauses.push({ phoneNormalized: phoneCtx.phoneNormalized });
      }
      const activeFirstOrderRedemption = await db.couponRedemption.findFirst({
        where: {
          status: { in: ['RESERVED', 'COMMITTED'] },
          OR: orClauses,
          coupon: { audience: 'FIRST_ORDER' },
          ...(excludeOrderId ? { orderId: { not: excludeOrderId } } : {}),
        },
        select: { id: true },
      });
      if (activeFirstOrderRedemption) return false;
    }

    return true;
  }

  private async countCustomerUsesForCoupon(
    db: Prisma.TransactionClient | PrismaService,
    couponId: string,
    phoneCtx: { phoneNormalized: string | null; matchingUserIds: string[] },
    excludeOrderId?: string,
  ): Promise<number> {
    const orClauses: any[] = [{ userId: { in: phoneCtx.matchingUserIds } }];
    if (phoneCtx.phoneNormalized) {
      orClauses.push({ phoneNormalized: phoneCtx.phoneNormalized });
    }
    return db.couponRedemption.count({
      where: {
        couponId,
        status: { in: ['RESERVED', 'COMMITTED'] },
        OR: orClauses,
        ...(excludeOrderId ? { orderId: { not: excludeOrderId } } : {}),
      },
    });
  }

  async getFirstOrderEligibility(userId: string) {
    const phoneCtx = await this.getUserPhoneContext(this.prisma, userId);
    const eligible = await this.isFirstOrderEligible(this.prisma, userId, phoneCtx);
    return { success: true, firstOrderEligible: eligible };
  }

  /**
   * Public, non-personal hints safe to show to guests (never leaks eligibility).
   */
  async getPublicHints() {
    const now = new Date();
    const coupons = await this.prisma.coupon.findMany({
      where: {
        isArchived: false,
        isActive: true,
        showInList: true,
        OR: [{ startsAt: null }, { startsAt: { lte: now } }],
        AND: [{ OR: [{ endsAt: null }, { endsAt: { gte: now } }] }],
      },
      orderBy: [{ autoApply: 'desc' }, { createdAt: 'desc' }],
      take: 10,
    });

    const filtered = coupons.filter(
      (c) => c.totalUsageLimit === null || c.usedCount < c.totalUsageLimit,
    );

    return {
      success: true,
      hints: filtered.map((c) => ({
        code: c.code,
        title: c.title,
        label: buildCouponLabelText(c),
        audience: c.audience === 'FIRST_ORDER' ? 'FIRST_ORDER' : 'EVERYONE',
        minOrderRupees: paiseToRupees(c.minOrderPaise || 0),
        autoApply: Boolean(c.autoApply),
      })),
    };
  }

  /**
   * Lists customer-visible coupons alongside live personal eligibility & reasons.
   * Always served with Cache-Control: no-store.
   */
  async getAvailableCoupons(
    userId: string,
    params: {
      orderAmountPaise: number;
      grandTotalBeforeCouponPaise?: number;
      skipAutoApply?: boolean;
    },
  ) {
    const now = new Date();
    const [phoneCtx, coupons] = await Promise.all([
      this.getUserPhoneContext(this.prisma, userId),
      this.prisma.coupon.findMany({
        where: {
          isArchived: false,
          isActive: true,
          showInList: true,
        },
        orderBy: [{ autoApply: 'desc' }, { createdAt: 'desc' }],
      }),
    ]);

    const firstOrderEligible = await this.isFirstOrderEligible(
      this.prisma,
      userId,
      phoneCtx,
    );

    const evaluated = await Promise.all(
      coupons.map(async (coupon) => {
        const customerUsedCount = await this.countCustomerUsesForCoupon(
          this.prisma,
          coupon.id,
          phoneCtx,
        );
        const evaluation = evaluateCouponEligibility(coupon, {
          orderAmountPaise: params.orderAmountPaise,
          grandTotalBeforeCouponPaise: params.grandTotalBeforeCouponPaise,
          customerUsedCount,
          isFirstOrderEligible: firstOrderEligible,
          isAuthenticated: true,
          now,
        });
        return { coupon, evaluation };
      }),
    );

    const bestAuto = params.skipAutoApply ? null : selectBestAutoApplyCoupon(evaluated);

    const available: CustomerCouponSummary[] = [];
    const unavailable: CustomerCouponSummary[] = [];
    for (const item of evaluated) {
      const serialized = this.serializeCouponForPublic(item.coupon, item.evaluation);
      if (item.evaluation.eligible) {
        available.push(serialized);
      } else if (
        item.evaluation.reasonCode !== 'COUPON_EXPIRED' &&
        item.evaluation.reasonCode !== 'COUPON_NOT_STARTED'
      ) {
        unavailable.push(serialized);
      }
    }

    available.sort((a, b) => b.discountPaise - a.discountPaise || a.code.localeCompare(b.code));

    return {
      success: true,
      available,
      unavailable,
      autoApplyCoupon: bestAuto
        ? this.serializeCouponForPublic(bestAuto.coupon, bestAuto.evaluation)
        : null,
    };
  }

  /**
   * Evaluates either an explicitly supplied coupon code or picks the best
   * auto-apply coupon when no code is provided and skipAutoApply is false.
   */
  async evaluateForCustomer(
    userId: string,
    params: {
      code?: string | null;
      orderAmountPaise: number;
      grandTotalBeforeCouponPaise?: number;
      skipAutoApply?: boolean;
    },
  ): Promise<{
    success: boolean;
    applied: CustomerCouponSummary | null;
    autoApplied: boolean;
    error: string | null;
    reasonCode: string | null;
  }> {
    const cleanCode = normalizeCouponCode(params.code);
    const now = new Date();
    const phoneCtx = await this.getUserPhoneContext(this.prisma, userId);

    if (cleanCode) {
      const coupon = await this.prisma.coupon.findUnique({ where: { code: cleanCode } });
      if (!coupon) {
        return {
          success: true,
          applied: null,
          autoApplied: false,
          error: 'This coupon code is not valid.',
          reasonCode: 'COUPON_INVALID',
        };
      }
      const [firstOrderEligible, customerUsedCount] = await Promise.all([
        coupon.audience === 'FIRST_ORDER'
          ? this.isFirstOrderEligible(this.prisma, userId, phoneCtx)
          : Promise.resolve(true),
        this.countCustomerUsesForCoupon(this.prisma, coupon.id, phoneCtx),
      ]);

      const evaluation = evaluateCouponEligibility(coupon, {
        orderAmountPaise: params.orderAmountPaise,
        grandTotalBeforeCouponPaise: params.grandTotalBeforeCouponPaise,
        customerUsedCount,
        isFirstOrderEligible: firstOrderEligible,
        isAuthenticated: true,
        now,
      });

      if (!evaluation.eligible) {
        return {
          success: true,
          applied: null,
          autoApplied: false,
          error: evaluation.reasonMessage || 'Coupon cannot be applied.',
          reasonCode: evaluation.reasonCode,
        };
      }

      return {
        success: true,
        applied: this.serializeCouponForPublic(coupon, evaluation),
        autoApplied: false,
        error: null,
        reasonCode: null,
      };
    }

    if (params.skipAutoApply) {
      return {
        success: true,
        applied: null,
        autoApplied: false,
        error: null,
        reasonCode: null,
      };
    }

    const candidates = await this.prisma.coupon.findMany({
      where: {
        isArchived: false,
        isActive: true,
        autoApply: true,
      },
    });
    if (candidates.length === 0) {
      return {
        success: true,
        applied: null,
        autoApplied: false,
        error: null,
        reasonCode: null,
      };
    }

    const needsFirstOrder = candidates.some((c) => c.audience === 'FIRST_ORDER');
    const firstOrderEligible = needsFirstOrder
      ? await this.isFirstOrderEligible(this.prisma, userId, phoneCtx)
      : true;

    const evaluated = await Promise.all(
      candidates.map(async (coupon) => {
        const customerUsedCount = await this.countCustomerUsesForCoupon(
          this.prisma,
          coupon.id,
          phoneCtx,
        );
        const evaluation = evaluateCouponEligibility(coupon, {
          orderAmountPaise: params.orderAmountPaise,
          grandTotalBeforeCouponPaise: params.grandTotalBeforeCouponPaise,
          customerUsedCount,
          isFirstOrderEligible: firstOrderEligible,
          isAuthenticated: true,
          now,
        });
        return { coupon, evaluation };
      }),
    );

    const best = selectBestAutoApplyCoupon(evaluated);
    if (!best) {
      return {
        success: true,
        applied: null,
        autoApplied: false,
        error: null,
        reasonCode: null,
      };
    }

    return {
      success: true,
      applied: this.serializeCouponForPublic(best.coupon, best.evaluation),
      autoApplied: true,
      error: null,
      reasonCode: null,
    };
  }

  /**
   * Reserves (online) or commits (COD) a coupon inside the checkout DB transaction.
   * Uses SELECT ... FOR UPDATE on the coupon row so two concurrent checkouts can
   * never exceed totalUsageLimit or double-use a single-use/FIRST_ORDER coupon.
   */
  async reserveCouponForOrder(
    tx: Prisma.TransactionClient,
    params: {
      userId: string;
      orderId: string;
      code?: string | null;
      skipAutoApply?: boolean;
      orderAmountPaise: number;
      grandTotalBeforeCouponPaise: number;
      commitImmediately: boolean;
      now?: Date;
    },
  ): Promise<AppliedCouponReservation | null> {
    const now = params.now ?? new Date();
    const explicitCode = normalizeCouponCode(params.code);
    const phoneCtx = await this.getUserPhoneContext(tx, params.userId);

    let candidateId: string | null = null;
    let autoApplied = false;

    if (explicitCode) {
      const found = await tx.coupon.findUnique({ where: { code: explicitCode } });
      if (!found) {
        throw new BadRequestException('This coupon code is not valid.');
      }
      candidateId = found.id;
    } else if (!params.skipAutoApply) {
      const autoCandidates = await tx.coupon.findMany({
        where: {
          isArchived: false,
          isActive: true,
          autoApply: true,
        },
      });
      if (autoCandidates.length === 0) return null;

      const firstOrderEligible = autoCandidates.some((c) => c.audience === 'FIRST_ORDER')
        ? await this.isFirstOrderEligible(tx, params.userId, phoneCtx, params.orderId)
        : true;

      const evaluated = await Promise.all(
        autoCandidates.map(async (coupon) => {
          const customerUsedCount = await this.countCustomerUsesForCoupon(
            tx,
            coupon.id,
            phoneCtx,
            params.orderId,
          );
          return {
            coupon,
            evaluation: evaluateCouponEligibility(coupon, {
              orderAmountPaise: params.orderAmountPaise,
              grandTotalBeforeCouponPaise: params.grandTotalBeforeCouponPaise,
              customerUsedCount,
              isFirstOrderEligible: firstOrderEligible,
              isAuthenticated: true,
              now,
            }),
          };
        }),
      );

      const best = selectBestAutoApplyCoupon(evaluated);
      if (!best) return null;
      candidateId = best.coupon.id;
      autoApplied = true;
    } else {
      return null;
    }

    // Lock the coupon row in PostgreSQL to serialize usage counts & FIRST_ORDER races.
    if (typeof (tx as any).$queryRaw === 'function') {
      await (tx as any).$queryRaw`SELECT "id" FROM "coupons" WHERE "id" = ${candidateId} FOR UPDATE`;
    }

    const coupon = await tx.coupon.findUnique({ where: { id: candidateId } });
    if (!coupon) {
      if (explicitCode) {
        throw new BadRequestException('This coupon code is not valid.');
      }
      return null;
    }

    const [firstOrderEligible, customerUsedCount] = await Promise.all([
      coupon.audience === 'FIRST_ORDER'
        ? this.isFirstOrderEligible(tx, params.userId, phoneCtx, params.orderId)
        : Promise.resolve(true),
      this.countCustomerUsesForCoupon(tx, coupon.id, phoneCtx, params.orderId),
    ]);

    const evaluation = evaluateCouponEligibility(coupon, {
      orderAmountPaise: params.orderAmountPaise,
      grandTotalBeforeCouponPaise: params.grandTotalBeforeCouponPaise,
      customerUsedCount,
      isFirstOrderEligible: firstOrderEligible,
      isAuthenticated: true,
      now,
    });

    if (!evaluation.eligible) {
      if (explicitCode) {
        throw new ConflictException(evaluation.reasonMessage || 'Coupon cannot be applied.');
      }
      return null;
    }

    // Atomic conditional increment protects totalUsageLimit even if row lock is mocked out.
    const incResult = await tx.coupon.updateMany({
      where: {
        id: coupon.id,
        ...(coupon.totalUsageLimit !== null && coupon.totalUsageLimit !== undefined
          ? { usedCount: { lt: coupon.totalUsageLimit } }
          : {}),
      },
      data: { usedCount: { increment: 1 } },
    });

    if (incResult.count === 0) {
      if (explicitCode) {
        throw new ConflictException('This coupon has reached its usage limit.');
      }
      return null;
    }

    if (
      coupon.totalUsageLimit !== null &&
      coupon.totalUsageLimit !== undefined &&
      Number(coupon.usedCount || 0) + 1 >= coupon.totalUsageLimit
    ) {
      this.siteRefresh?.bannersChanged();
    }

    await tx.couponRedemption.create({
      data: {
        couponId: coupon.id,
        orderId: params.orderId,
        userId: params.userId,
        phoneNormalized: phoneCtx.phoneNormalized,
        couponCode: coupon.code,
        discountPaise: evaluation.discountPaise,
        orderAmountPaise: params.orderAmountPaise,
        status: params.commitImmediately ? 'COMMITTED' : 'RESERVED',
        reservedAt: now,
        committedAt: params.commitImmediately ? now : null,
      },
    });

    return {
      couponId: coupon.id,
      code: coupon.code,
      type: coupon.type === 'FIXED' ? 'FIXED' : 'PERCENT',
      value: numericCouponValue(coupon.value),
      maxDiscountPaise: coupon.maxDiscountPaise ?? null,
      discountPaise: evaluation.discountPaise,
      discountRupees: evaluation.discountRupees,
      orderAmountPaise: params.orderAmountPaise,
      autoApplied,
      title: coupon.title,
      label: buildCouponLabelText(coupon),
    };
  }

  /**
   * Splits coupon discount across OrderItems in exact integer paise.
   */
  allocateAcrossItems(
    items: Array<{ totalPrice: number }>,
    discountPaise: number,
  ): number[] {
    return allocateCouponDiscountAcrossItems(
      items.map((i) => ({ totalPricePaise: rupeesToPaise(i.totalPrice) })),
      discountPaise,
    );
  }

  /**
   * Promotes a RESERVED redemption to COMMITTED once online payment confirms.
   * Safe to call multiple times.
   */
  async commitRedemptionForOrder(
    tx: Prisma.TransactionClient,
    orderId: string,
    now: Date = new Date(),
  ): Promise<boolean> {
    if (typeof (tx as any).couponRedemption?.updateMany !== 'function') return false;
    const res = await tx.couponRedemption.updateMany({
      where: {
        orderId,
        status: 'RESERVED',
      },
      data: {
        status: 'COMMITTED',
        committedAt: now,
      },
    });
    return res.count > 0;
  }

  /**
   * Releases a RESERVED or COMMITTED coupon redemption once (idempotent).
   * Decrements coupon.usedCount atomically only when the status transition wins.
   */
  async releaseRedemptionForOrder(
    tx: Prisma.TransactionClient,
    orderId: string,
    reason: string,
    now: Date = new Date(),
  ): Promise<boolean> {
    if (typeof (tx as any).couponRedemption?.findUnique !== 'function') return false;
    const redemption = await tx.couponRedemption.findUnique({
      where: { orderId },
      select: { id: true, couponId: true, status: true },
    });
    if (!redemption || redemption.status === 'RELEASED') {
      return false;
    }

    const updated = await tx.couponRedemption.updateMany({
      where: {
        id: redemption.id,
        status: { in: ['RESERVED', 'COMMITTED'] },
      },
      data: {
        status: 'RELEASED',
        releasedAt: now,
        releaseReason: reason.slice(0, 250),
      },
    });

    if (updated.count === 0) return false;

    if (typeof (tx as any).$executeRaw === 'function') {
      await (tx as any).$executeRaw`UPDATE "coupons" SET "usedCount" = GREATEST(0, "usedCount" - 1), "updatedAt" = ${now} WHERE "id" = ${redemption.couponId}`;
    } else if (typeof tx.coupon?.findUnique === 'function') {
      const c = await tx.coupon.findUnique({
        where: { id: redemption.couponId },
        select: { usedCount: true },
      });
      await tx.coupon.update({
        where: { id: redemption.couponId },
        data: { usedCount: Math.max(0, Number(c?.usedCount || 0) - 1) },
      });
    }

    return true;
  }

  // ---------------------------------------------------------------------------
  // Admin Methods
  // ---------------------------------------------------------------------------

  private validateAndBuildWriteData(
    dto: CreateCouponDto | UpdateCouponDto,
    existing?: any,
  ) {
    const type = (dto.type ?? existing?.type ?? 'PERCENT') as 'PERCENT' | 'FIXED';
    const value = dto.value ?? (existing ? numericCouponValue(existing.value) : 0);

    if (!Number.isFinite(value) || value <= 0) {
      throw new BadRequestException('Discount value must be greater than 0.');
    }
    if (type === 'PERCENT' && (value < 1 || value > 100)) {
      throw new BadRequestException('Percentage discount must be between 1 and 100.');
    }

    const rawCode = dto.code !== undefined ? normalizeCouponCode(dto.code) : existing?.code;
    if (!rawCode || !CODE_PATTERN.test(rawCode)) {
      throw new BadRequestException(
        'Coupon code must be 3-40 uppercase letters, numbers, hyphens, or underscores.',
      );
    }

    const maxDiscountPaise =
      type === 'FIXED'
        ? null
        : dto.maxDiscountRupees !== undefined
          ? dto.maxDiscountRupees === null
            ? null
            : rupeesToPaise(dto.maxDiscountRupees)
          : existing?.maxDiscountPaise ?? null;

    if (maxDiscountPaise !== null && maxDiscountPaise <= 0) {
      throw new BadRequestException('Maximum discount must be greater than 0.');
    }

    const minOrderPaise =
      dto.minOrderRupees !== undefined
        ? rupeesToPaise(dto.minOrderRupees)
        : existing?.minOrderPaise ?? 0;

    const startsAt =
      dto.startsAt !== undefined
        ? parseIstDateInput(dto.startsAt, false)
        : existing?.startsAt
          ? new Date(existing.startsAt)
          : null;
    const endsAt =
      dto.endsAt !== undefined
        ? parseIstDateInput(dto.endsAt, true)
        : existing?.endsAt
          ? new Date(existing.endsAt)
          : null;

    if (dto.startsAt && !startsAt) {
      throw new BadRequestException('Start date is invalid.');
    }
    if (dto.endsAt && !endsAt) {
      throw new BadRequestException('End date is invalid.');
    }
    if (startsAt && endsAt && endsAt.getTime() <= startsAt.getTime()) {
      throw new BadRequestException('End date must be after start date.');
    }

    return {
      code: rawCode,
      title: (dto.title ?? existing?.title ?? '').trim(),
      type,
      value: Number(value.toFixed(2)),
      maxDiscountPaise,
      minOrderPaise,
      audience: dto.audience ?? existing?.audience ?? 'EVERYONE',
      autoApply: dto.autoApply ?? existing?.autoApply ?? false,
      perCustomerLimit:
        dto.perCustomerLimit !== undefined
          ? dto.perCustomerLimit
          : existing?.perCustomerLimit ?? null,
      totalUsageLimit:
        dto.totalUsageLimit !== undefined
          ? dto.totalUsageLimit
          : existing?.totalUsageLimit ?? null,
      startsAt,
      endsAt,
      showInList: dto.showInList ?? existing?.showInList ?? true,
      isActive: dto.isActive ?? existing?.isActive ?? false,
    };
  }

  private async logAdminAudit(
    admin: any,
    action: string,
    entityId: string,
    oldData: any,
    newData: any,
  ) {
    // Note: audit_logs.userId FK references users(id), NOT admins(id).
    // Always keep userId undefined and store admin metadata in newData.
    await this.auditService.log({
      userId: undefined,
      action,
      entity: 'COUPON',
      entityId,
      oldData,
      newData: {
        ...newData,
        adminId: admin?.id ?? null,
        adminEmail: admin?.email ?? null,
        adminName: admin?.name ?? null,
      },
    });
  }

  async adminListCoupons(admin: any, query: AdminCouponsQueryDto) {
    assertCouponPermission(admin);
    const search = query.search?.trim().toUpperCase();
    const statusFilter = query.status?.trim().toUpperCase();

    const coupons = await this.prisma.coupon.findMany({
      where: search
        ? {
            OR: [
              { code: { contains: search, mode: 'insensitive' } },
              { title: { contains: search, mode: 'insensitive' } },
            ],
          }
        : undefined,
      orderBy: [{ isArchived: 'asc' }, { createdAt: 'desc' }],
    });

    const redemptions = await this.prisma.couponRedemption.findMany({
      select: {
        couponId: true,
        discountPaise: true,
        status: true,
      },
    });

    const statsByCoupon = new Map<
      string,
      { totalDiscountPaise: number; orderCount: number; activeReservations: number; releasedCount: number }
    >();
    for (const r of redemptions) {
      const entry = statsByCoupon.get(r.couponId) || {
        totalDiscountPaise: 0,
        orderCount: 0,
        activeReservations: 0,
        releasedCount: 0,
      };
      if (r.status === 'COMMITTED') {
        entry.orderCount += 1;
        entry.totalDiscountPaise += r.discountPaise;
      } else if (r.status === 'RESERVED') {
        entry.activeReservations += 1;
        entry.totalDiscountPaise += r.discountPaise;
      } else {
        entry.releasedCount += 1;
      }
      statsByCoupon.set(r.couponId, entry);
    }

    const mapped = coupons
      .map((c) => this.serializeCouponForAdmin(c, statsByCoupon.get(c.id)))
      .filter((c) => {
        if (!statusFilter || statusFilter === 'ALL') return true;
        return c.status === statusFilter;
      });

    return {
      success: true,
      data: mapped,
      report: await this.buildReportSummary(coupons, redemptions),
    };
  }

  private async buildReportSummary(coupons: any[], redemptions: any[]) {
    let totalUses = 0;
    let totalDiscountPaise = 0;
    let totalOrders = 0;
    let activeReservations = 0;
    let releasedCount = 0;

    for (const r of redemptions) {
      if (r.status === 'COMMITTED') {
        totalUses += 1;
        totalOrders += 1;
        totalDiscountPaise += r.discountPaise;
      } else if (r.status === 'RESERVED') {
        totalUses += 1;
        activeReservations += 1;
        totalDiscountPaise += r.discountPaise;
      } else {
        releasedCount += 1;
      }
    }

    return {
      totalCoupons: coupons.length,
      activeCoupons: coupons.filter((c) => computeCouponStatus(c) === 'ACTIVE').length,
      totalUses,
      totalOrders,
      activeReservations,
      releasedCount,
      totalDiscountRupees: paiseToRupees(totalDiscountPaise),
    };
  }

  async adminGetCoupon(admin: any, id: string) {
    assertCouponPermission(admin);
    const coupon = await this.prisma.coupon.findUnique({ where: { id } });
    if (!coupon) throw new NotFoundException('Coupon not found.');
    const redemptions = await this.prisma.couponRedemption.findMany({
      where: { couponId: id },
      select: { discountPaise: true, status: true },
    });
    const stats = redemptions.reduce(
      (acc, r) => {
        if (r.status === 'COMMITTED') {
          acc.orderCount += 1;
          acc.totalDiscountPaise += r.discountPaise;
        } else if (r.status === 'RESERVED') {
          acc.activeReservations += 1;
          acc.totalDiscountPaise += r.discountPaise;
        } else {
          acc.releasedCount += 1;
        }
        return acc;
      },
      { totalDiscountPaise: 0, orderCount: 0, activeReservations: 0, releasedCount: 0 },
    );
    return { success: true, data: this.serializeCouponForAdmin(coupon, stats) };
  }

  async adminCreateCoupon(admin: any, dto: CreateCouponDto) {
    assertCouponPermission(admin);
    const data = this.validateAndBuildWriteData(dto);
    if (!data.title) {
      throw new BadRequestException('Title is required.');
    }

    const existing = await this.prisma.coupon.findUnique({ where: { code: data.code } });
    if (existing) {
      throw new ConflictException(`Coupon code ${data.code} already exists.`);
    }

    const created = await this.prisma.coupon.create({ data });
    await this.logAdminAudit(admin, 'COUPON_CREATED', created.id, null, data);
    this.siteRefresh?.bannersChanged();
    return {
      success: true,
      message: `Coupon ${created.code} created.`,
      data: this.serializeCouponForAdmin(created),
    };
  }

  async adminUpdateCoupon(admin: any, id: string, dto: UpdateCouponDto) {
    assertCouponPermission(admin);
    const existing = await this.prisma.coupon.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Coupon not found.');

    const data = this.validateAndBuildWriteData(dto, existing);
    if (data.code !== existing.code) {
      const clash = await this.prisma.coupon.findUnique({ where: { code: data.code } });
      if (clash) {
        throw new ConflictException(`Coupon code ${data.code} already exists.`);
      }
    }

    const updated = await this.prisma.coupon.update({
      where: { id },
      data,
    });
    await this.logAdminAudit(admin, 'COUPON_UPDATED', id, existing, data);
    this.siteRefresh?.bannersChanged();
    return {
      success: true,
      message: `Coupon ${updated.code} updated.`,
      data: this.serializeCouponForAdmin(updated),
    };
  }

  async adminDuplicateCoupon(admin: any, id: string) {
    assertCouponPermission(admin);
    const existing = await this.prisma.coupon.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Coupon not found.');

    let candidateCode = `${existing.code}_COPY`;
    let suffix = 2;
    while (await this.prisma.coupon.findUnique({ where: { code: candidateCode } })) {
      candidateCode = `${existing.code}_COPY${suffix}`;
      suffix += 1;
    }

    const created = await this.prisma.coupon.create({
      data: {
        code: candidateCode.slice(0, 40),
        title: `${existing.title} (Copy)`,
        type: existing.type,
        value: existing.value,
        maxDiscountPaise: existing.maxDiscountPaise,
        minOrderPaise: existing.minOrderPaise,
        audience: existing.audience,
        autoApply: existing.autoApply,
        perCustomerLimit: existing.perCustomerLimit,
        totalUsageLimit: existing.totalUsageLimit,
        startsAt: existing.startsAt,
        endsAt: existing.endsAt,
        showInList: existing.showInList,
        isActive: false, // duplicated coupons start OFF safely
        isArchived: false,
      },
    });
    await this.logAdminAudit(admin, 'COUPON_DUPLICATED', created.id, { sourceId: id }, { code: created.code });
    this.siteRefresh?.bannersChanged();
    return {
      success: true,
      message: `Duplicated as ${created.code} (switched OFF).`,
      data: this.serializeCouponForAdmin(created),
    };
  }

  async adminToggleCoupon(admin: any, id: string, dto: ToggleCouponDto) {
    assertCouponPermission(admin);
    const existing = await this.prisma.coupon.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Coupon not found.');
    if (existing.isArchived && dto.isActive) {
      throw new BadRequestException('Archived coupons cannot be turned back on.');
    }

    const updated = await this.prisma.coupon.update({
      where: { id },
      data: { isActive: dto.isActive },
    });
    await this.logAdminAudit(
      admin,
      'COUPON_TOGGLED',
      id,
      { isActive: existing.isActive },
      { isActive: dto.isActive, code: updated.code },
    );
    this.siteRefresh?.bannersChanged();
    return {
      success: true,
      message: `${updated.code} is now ${dto.isActive ? 'ON' : 'OFF'}.`,
      data: this.serializeCouponForAdmin(updated),
    };
  }

  async adminArchiveCoupon(admin: any, id: string) {
    assertCouponPermission(admin);
    const existing = await this.prisma.coupon.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Coupon not found.');

    const updated = await this.prisma.coupon.update({
      where: { id },
      data: { isArchived: true, isActive: false },
    });
    await this.logAdminAudit(
      admin,
      'COUPON_ARCHIVED',
      id,
      { isArchived: existing.isArchived, isActive: existing.isActive },
      { isArchived: true, isActive: false, code: updated.code },
    );
    this.siteRefresh?.bannersChanged();
    return {
      success: true,
      message: `Coupon ${updated.code} archived.`,
      data: this.serializeCouponForAdmin(updated),
    };
  }

  async adminDeleteCoupon(admin: any, id: string) {
    assertCouponPermission(admin);
    const existing = await this.prisma.coupon.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Coupon not found.');

    const [redemptionCount, orderCount] = await Promise.all([
      this.prisma.couponRedemption.count({ where: { couponId: id } }),
      this.prisma.order.count({ where: { couponId: id } }),
    ]);
    if (redemptionCount > 0 || orderCount > 0 || existing.usedCount > 0) {
      throw new ConflictException(
        'Used coupons cannot be deleted. Archive this coupon instead.',
      );
    }

    await this.prisma.coupon.delete({ where: { id } });
    await this.logAdminAudit(admin, 'COUPON_DELETED', id, existing, { deleted: true });
    this.siteRefresh?.bannersChanged();
    return { success: true, message: `Coupon ${existing.code} deleted.` };
  }

  async adminGetReport(admin: any) {
    assertCouponPermission(admin);
    const [coupons, redemptions, recentRedemptions] = await Promise.all([
      this.prisma.coupon.findMany({ orderBy: { usedCount: 'desc' } }),
      this.prisma.couponRedemption.findMany({
        select: { couponId: true, discountPaise: true, status: true },
      }),
      this.prisma.couponRedemption.findMany({
        take: 25,
        orderBy: { createdAt: 'desc' },
        include: {
          order: { select: { orderNumber: true, grandTotal: true, orderStatus: true } },
          user: { select: { name: true, email: true, phone: true } },
        },
      }),
    ]);

    const summary = await this.buildReportSummary(coupons, redemptions);
    return {
      success: true,
      data: {
        summary,
        recentRedemptions: recentRedemptions.map((r) => ({
          id: r.id,
          couponCode: r.couponCode,
          orderNumber: r.order?.orderNumber ?? null,
          orderStatus: r.order?.orderStatus ?? null,
          orderGrandTotal: r.order?.grandTotal ?? null,
          customerName: r.user?.name || r.user?.email || 'Customer',
          discountRupees: paiseToRupees(r.discountPaise),
          status: r.status,
          createdAt: r.createdAt.toISOString(),
        })),
      },
    };
  }
}

export { formatRupeesCompact };
