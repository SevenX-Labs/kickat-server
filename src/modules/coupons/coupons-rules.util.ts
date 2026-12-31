export type CouponType = 'PERCENT' | 'FIXED';
export type CouponAudience = 'EVERYONE' | 'FIRST_ORDER';
export type CouponComputedStatus =
  | 'ARCHIVED'
  | 'OFF'
  | 'SCHEDULED'
  | 'EXPIRED'
  | 'LIMIT_REACHED'
  | 'ACTIVE';

export interface CouponLike {
  id: string;
  code: string;
  title: string;
  type: string;
  value: number | string | { toString(): string };
  maxDiscountPaise: number | null;
  minOrderPaise: number;
  audience: string;
  autoApply: boolean;
  perCustomerLimit: number | null;
  totalUsageLimit: number | null;
  usedCount: number;
  startsAt: Date | string | null;
  endsAt: Date | string | null;
  showInList: boolean;
  isActive: boolean;
  isArchived: boolean;
}

export const MIN_PAYABLE_PAISE = 100; // Rs 1

export function rupeesToPaise(amount: number): number {
  if (!Number.isFinite(amount)) return 0;
  return Math.max(0, Math.round((amount + Number.EPSILON) * 100));
}

export function paiseToRupees(paise: number): number {
  return Math.round(paise) / 100;
}

export function formatRupeesCompact(paise: number): string {
  const rs = paiseToRupees(paise);
  return Number.isInteger(rs) ? String(rs) : rs.toFixed(2);
}

export function normalizeCouponCode(code: string | null | undefined): string {
  return String(code ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
}

/**
 * Extracts a normalized 10-digit Indian mobile number when available so
 * phone formats like "+91 9876543210", "919876543210", and "9876543210" match.
 */
export function normalizePhoneDigits(phone?: string | null): string | null {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length < 10) return null;
  return digits.slice(-10);
}

/**
 * Converts an input date string into a UTC Date representing IST (+05:30) when
 * no explicit timezone offset is provided.
 */
export function parseIstDateInput(
  input?: string | Date | null,
  isEndOfDay: boolean = false,
): Date | null {
  if (!input) return null;
  if (input instanceof Date) {
    return Number.isNaN(input.getTime()) ? null : input;
  }
  const raw = String(input).trim();
  if (!raw) return null;

  // Date-only "YYYY-MM-DD" → midnight or 23:59:59.999 IST
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const time = isEndOfDay ? '23:59:59.999' : '00:00:00.000';
    const d = new Date(`${raw}T${time}+05:30`);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  // Datetime-local "YYYY-MM-DDTHH:mm" or "YYYY-MM-DDTHH:mm:ss" without zone → assume IST
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/.test(raw)) {
    const withSeconds = raw.length === 16 ? `${raw}:00` : raw;
    const d = new Date(`${withSeconds}+05:30`);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function formatIstShortDate(date: Date | string | null | undefined): string {
  if (!date) return '';
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  });
}

export function numericCouponValue(value: CouponLike['value']): number {
  const n = Number(typeof value === 'object' && value !== null ? value.toString() : value);
  return Number.isFinite(n) ? n : 0;
}

export function computeCouponStatus(
  coupon: CouponLike,
  now: Date = new Date(),
): CouponComputedStatus {
  if (coupon.isArchived) return 'ARCHIVED';
  if (!coupon.isActive) return 'OFF';
  const startsAt = coupon.startsAt ? new Date(coupon.startsAt) : null;
  const endsAt = coupon.endsAt ? new Date(coupon.endsAt) : null;
  if (startsAt && now.getTime() < startsAt.getTime()) return 'SCHEDULED';
  if (endsAt && now.getTime() > endsAt.getTime()) return 'EXPIRED';
  if (
    coupon.totalUsageLimit !== null &&
    coupon.totalUsageLimit !== undefined &&
    coupon.usedCount >= coupon.totalUsageLimit
  ) {
    return 'LIMIT_REACHED';
  }
  return 'ACTIVE';
}

/**
 * Computes raw and capped coupon discount in integer paise.
 * - Discount applies only to product subtotal (after offers & VIP price),
 *   never delivery fee, COD fee, GST, or extra fees.
 * - Final payable must stay >= Rs 1 (100 paise).
 */
export function computeCouponDiscountPaise(
  coupon: Pick<CouponLike, 'type' | 'value' | 'maxDiscountPaise'>,
  orderAmountPaise: number,
  grandTotalBeforeCouponPaise?: number,
): number {
  const cleanOrderPaise = Math.max(0, Math.round(orderAmountPaise));
  if (cleanOrderPaise <= 0) return 0;

  const val = numericCouponValue(coupon.value);
  if (val <= 0) return 0;

  let rawDiscountPaise = 0;
  if (coupon.type === 'PERCENT') {
    const pctBasisPoints = Math.round(val * 100); // e.g. 10.5% -> 1050
    rawDiscountPaise = Math.floor((cleanOrderPaise * pctBasisPoints) / 10000);
    if (coupon.maxDiscountPaise !== null && coupon.maxDiscountPaise !== undefined) {
      rawDiscountPaise = Math.min(rawDiscountPaise, Math.max(0, Math.round(coupon.maxDiscountPaise)));
    }
  } else {
    rawDiscountPaise = rupeesToPaise(val);
  }

  let capped = Math.min(rawDiscountPaise, cleanOrderPaise);

  if (grandTotalBeforeCouponPaise !== undefined && grandTotalBeforeCouponPaise !== null) {
    const cleanGrandPaise = Math.max(0, Math.round(grandTotalBeforeCouponPaise));
    const payableHeadroom = Math.max(0, cleanGrandPaise - MIN_PAYABLE_PAISE);
    capped = Math.min(capped, payableHeadroom);
  }

  return Math.max(0, capped);
}

/**
 * Splits a coupon discount exactly across order items using largest-remainder
 * allocation so SUM(allocations) === totalDiscountPaise and no item discount
 * exceeds that item's totalPricePaise.
 */
export function allocateCouponDiscountAcrossItems(
  items: Array<{ totalPricePaise: number }>,
  totalDiscountPaise: number,
): number[] {
  const n = items.length;
  if (n === 0) return [];
  const target = Math.max(0, Math.round(totalDiscountPaise));
  const cleanTotals = items.map((i) => Math.max(0, Math.round(i.totalPricePaise)));
  const sumTotal = cleanTotals.reduce((a, b) => a + b, 0);
  if (target <= 0 || sumTotal <= 0) {
    return cleanTotals.map(() => 0);
  }

  const cappedTarget = Math.min(target, sumTotal);
  const exactShares = cleanTotals.map((t) => (cappedTarget * t) / sumTotal);
  const baseShares = exactShares.map((s, idx) => Math.min(cleanTotals[idx], Math.floor(s)));
  let remainder = cappedTarget - baseShares.reduce((a, b) => a + b, 0);

  if (remainder > 0) {
    const orderByFraction = exactShares
      .map((s, idx) => ({ idx, frac: s - Math.floor(s) }))
      .sort((a, b) => b.frac - a.frac || a.idx - b.idx);

    let ptr = 0;
    while (remainder > 0 && ptr < orderByFraction.length * 2) {
      const idx = orderByFraction[ptr % orderByFraction.length].idx;
      if (baseShares[idx] < cleanTotals[idx]) {
        baseShares[idx] += 1;
        remainder -= 1;
      }
      ptr += 1;
    }
  }

  return baseShares;
}

export type CouponReasonCode =
  | 'COUPON_INVALID'
  | 'COUPON_ARCHIVED'
  | 'COUPON_INACTIVE'
  | 'COUPON_NOT_STARTED'
  | 'COUPON_EXPIRED'
  | 'COUPON_TOTAL_LIMIT'
  | 'COUPON_MIN_ORDER'
  | 'COUPON_FIRST_ORDER_ONLY'
  | 'COUPON_ALREADY_USED'
  | 'COUPON_NO_DISCOUNT';

export interface CouponEligibilityContext {
  orderAmountPaise: number;
  grandTotalBeforeCouponPaise?: number;
  customerUsedCount: number;
  isFirstOrderEligible: boolean;
  isAuthenticated: boolean;
  now?: Date;
}

export interface CouponEvaluationResult {
  eligible: boolean;
  reasonCode: CouponReasonCode | null;
  reasonMessage: string | null;
  discountPaise: number;
  discountRupees: number;
}

export function evaluateCouponEligibility(
  coupon: CouponLike,
  ctx: CouponEligibilityContext,
): CouponEvaluationResult {
  const now = ctx.now ?? new Date();
  const deny = (
    reasonCode: CouponReasonCode,
    reasonMessage: string,
  ): CouponEvaluationResult => ({
    eligible: false,
    reasonCode,
    reasonMessage,
    discountPaise: 0,
    discountRupees: 0,
  });

  if (coupon.isArchived) {
    return deny('COUPON_ARCHIVED', 'This coupon is no longer available.');
  }
  if (!coupon.isActive) {
    return deny('COUPON_INACTIVE', 'This coupon is currently unavailable.');
  }
  if (coupon.startsAt && now.getTime() < new Date(coupon.startsAt).getTime()) {
    return deny(
      'COUPON_NOT_STARTED',
      `This coupon starts on ${formatIstShortDate(coupon.startsAt)}.`,
    );
  }
  if (coupon.endsAt && now.getTime() > new Date(coupon.endsAt).getTime()) {
    return deny('COUPON_EXPIRED', 'This coupon has expired.');
  }
  if (
    coupon.totalUsageLimit !== null &&
    coupon.totalUsageLimit !== undefined &&
    coupon.usedCount >= coupon.totalUsageLimit
  ) {
    return deny('COUPON_TOTAL_LIMIT', 'This coupon has reached its usage limit.');
  }
  if (ctx.isAuthenticated && coupon.audience === 'FIRST_ORDER' && !ctx.isFirstOrderEligible) {
    return deny('COUPON_FIRST_ORDER_ONLY', 'This coupon is only for first-time orders.');
  }
  if (
    ctx.isAuthenticated &&
    coupon.perCustomerLimit !== null &&
    coupon.perCustomerLimit !== undefined &&
    ctx.customerUsedCount >= coupon.perCustomerLimit
  ) {
    return deny('COUPON_ALREADY_USED', 'You have already used this coupon.');
  }
  if (coupon.minOrderPaise > 0 && ctx.orderAmountPaise < coupon.minOrderPaise) {
    const shortfallPaise = coupon.minOrderPaise - ctx.orderAmountPaise;
    return deny(
      'COUPON_MIN_ORDER',
      `Add Rs ${formatRupeesCompact(shortfallPaise)} more to use this coupon.`,
    );
  }

  const discountPaise = computeCouponDiscountPaise(
    coupon,
    ctx.orderAmountPaise,
    ctx.grandTotalBeforeCouponPaise,
  );
  if (discountPaise <= 0) {
    return deny(
      'COUPON_NO_DISCOUNT',
      'This coupon cannot reduce your order total below Rs 1.',
    );
  }

  return {
    eligible: true,
    reasonCode: null,
    reasonMessage: null,
    discountPaise,
    discountRupees: paiseToRupees(discountPaise),
  };
}

export function buildCouponLabelText(coupon: CouponLike): string {
  const val = numericCouponValue(coupon.value);
  if (coupon.type === 'PERCENT') {
    const pct = Number.isInteger(val) ? String(val) : val.toFixed(1);
    const maxText =
      coupon.maxDiscountPaise !== null && coupon.maxDiscountPaise !== undefined
        ? ` up to Rs ${formatRupeesCompact(coupon.maxDiscountPaise)}`
        : '';
    return `${pct}% off${maxText}`;
  }
  return `Rs ${formatRupeesCompact(rupeesToPaise(val))} off`;
}

export function selectBestAutoApplyCoupon<
  T extends { coupon: CouponLike; evaluation: CouponEvaluationResult },
>(candidates: T[]): T | null {
  const eligible = candidates.filter((c) => c.coupon.autoApply && c.evaluation.eligible);
  if (eligible.length === 0) return null;

  eligible.sort((a, b) => {
    if (b.evaluation.discountPaise !== a.evaluation.discountPaise) {
      return b.evaluation.discountPaise - a.evaluation.discountPaise;
    }
    const aEnd = a.coupon.endsAt ? new Date(a.coupon.endsAt).getTime() : Number.MAX_SAFE_INTEGER;
    const bEnd = b.coupon.endsAt ? new Date(b.coupon.endsAt).getTime() : Number.MAX_SAFE_INTEGER;
    if (aEnd !== bEnd) return aEnd - bEnd;
    return a.coupon.code.localeCompare(b.coupon.code);
  });

  return eligible[0];
}

/**
 * Prisma order filter for orders that DO NOT count against FIRST_ORDER eligibility:
 * - Cancelled or RTO (refused/returned-to-origin)
 * - Unpaid / failed online orders still in PENDING
 * Returned customer orders (RETURN_INITIATED / RETURNED) DO count as the first order.
 */
export const NON_COUNTING_FIRST_ORDER_STATUSES = [
  'CANCELLED',
  'RTO_INITIATED',
  'RTO_IN_TRANSIT',
  'RTO_DELIVERED',
] as const;

export function buildQualifyingOrderWhere() {
  return {
    orderStatus: { notIn: [...NON_COUNTING_FIRST_ORDER_STATUSES] },
    NOT: {
      AND: [
        { orderStatus: 'PENDING' },
        { paymentStatus: { in: ['PENDING', 'FAILED'] } },
      ],
    },
  };
}
