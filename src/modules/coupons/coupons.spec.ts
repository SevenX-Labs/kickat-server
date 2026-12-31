import {
  allocateCouponDiscountAcrossItems,
  buildQualifyingOrderWhere,
  computeCouponDiscountPaise,
  computeCouponStatus,
  evaluateCouponEligibility,
  normalizeCouponCode,
  normalizePhoneDigits,
  parseIstDateInput,
  selectBestAutoApplyCoupon,
} from './coupons-rules.util';
import { calculateFeesHelper } from '../cart/cart.service';

const baseCoupon = (overrides: Partial<any> = {}) => ({
  id: 'c-1',
  code: 'KICKAT10',
  title: '10% off your first order',
  type: 'PERCENT',
  value: 10,
  maxDiscountPaise: 5000,
  minOrderPaise: 0,
  audience: 'FIRST_ORDER',
  autoApply: true,
  perCustomerLimit: 1,
  totalUsageLimit: null,
  usedCount: 0,
  startsAt: null,
  endsAt: null,
  showInList: true,
  isActive: true,
  isArchived: false,
  ...overrides,
});

describe('Coupons rules & calculations', () => {
  it('normalizes coupon codes and Indian phone numbers', () => {
    expect(normalizeCouponCode('  kickat 10 ')).toBe('KICKAT10');
    expect(normalizePhoneDigits('+91 98765-43210')).toBe('9876543210');
    expect(normalizePhoneDigits('919876543210')).toBe('9876543210');
    expect(normalizePhoneDigits('12345')).toBeNull();
  });

  it('computes PERCENT discount with max cap and excludes delivery/COD fee', () => {
    const c = baseCoupon({ type: 'PERCENT', value: 10, maxDiscountPaise: 5000 });
    expect(computeCouponDiscountPaise(c, 37000, 41900)).toBe(3700); // Rs 370 -> Rs 37
    expect(computeCouponDiscountPaise(c, 50000, 50000)).toBe(5000); // Rs 500 -> Rs 50
    expect(computeCouponDiscountPaise(c, 150000, 150000)).toBe(5000); // Rs 1500 capped at Rs 50
  });

  it('computes FIXED rupee discount and keeps payable >= Rs 1 on very small orders', () => {
    const fixed = baseCoupon({ type: 'FIXED', value: 100, maxDiscountPaise: null });
    expect(computeCouponDiscountPaise(fixed, 50000, 50000)).toBe(10000);
    // Rs 40 item, Rs 0 delivery -> max discount is Rs 39 so payable stays Rs 1
    expect(computeCouponDiscountPaise(fixed, 4000, 4000)).toBe(3900);
    // Rs 1 item -> cannot discount below Rs 1
    expect(computeCouponDiscountPaise(fixed, 100, 100)).toBe(0);
    const ev = evaluateCouponEligibility(fixed, {
      orderAmountPaise: 100,
      grandTotalBeforeCouponPaise: 100,
      customerUsedCount: 0,
      isFirstOrderEligible: true,
      isAuthenticated: true,
    });
    expect(ev.eligible).toBe(false);
    expect(ev.reasonCode).toBe('COUPON_NO_DISCOUNT');
  });

  it('handles minimum order with clear shortfall message', () => {
    const c = baseCoupon({ minOrderPaise: 50000, audience: 'EVERYONE' });
    const ev = evaluateCouponEligibility(c, {
      orderAmountPaise: 45000,
      grandTotalBeforeCouponPaise: 45000,
      customerUsedCount: 0,
      isFirstOrderEligible: false,
      isAuthenticated: true,
    });
    expect(ev.eligible).toBe(false);
    expect(ev.reasonCode).toBe('COUPON_MIN_ORDER');
    expect(ev.reasonMessage).toBe('Add Rs 50 more to use this coupon.');
  });

  it('interprets date-only start/end dates in IST (+05:30)', () => {
    const start = parseIstDateInput('2027-01-01', false)!;
    const end = parseIstDateInput('2027-01-01', true)!;
    expect(start.toISOString()).toBe('2026-12-31T18:30:00.000Z');
    expect(end.toISOString()).toBe('2027-01-01T18:29:59.999Z');

    const c = baseCoupon({ startsAt: start, endsAt: end });
    expect(computeCouponStatus(c, new Date('2026-12-31T18:29:59Z'))).toBe('SCHEDULED');
    expect(computeCouponStatus(c, new Date('2027-01-01T10:00:00Z'))).toBe('ACTIVE');
    expect(computeCouponStatus(c, new Date('2027-01-01T18:30:01Z'))).toBe('EXPIRED');
  });

  it('enforces FIRST_ORDER, perCustomerLimit, and totalUsageLimit', () => {
    const c = baseCoupon({ totalUsageLimit: 5, usedCount: 5 });
    expect(
      evaluateCouponEligibility(c, {
        orderAmountPaise: 50000,
        customerUsedCount: 0,
        isFirstOrderEligible: true,
        isAuthenticated: true,
      }).reasonCode,
    ).toBe('COUPON_TOTAL_LIMIT');

    const first = baseCoupon();
    expect(
      evaluateCouponEligibility(first, {
        orderAmountPaise: 50000,
        customerUsedCount: 0,
        isFirstOrderEligible: false,
        isAuthenticated: true,
      }).reasonCode,
    ).toBe('COUPON_FIRST_ORDER_ONLY');

    expect(
      evaluateCouponEligibility(first, {
        orderAmountPaise: 50000,
        customerUsedCount: 1,
        isFirstOrderEligible: true,
        isAuthenticated: true,
      }).reasonCode,
    ).toBe('COUPON_ALREADY_USED');
  });

  it('selects the biggest eligible auto-apply discount', () => {
    const c1 = baseCoupon({ id: 'c1', code: 'SMALL10', value: 10, maxDiscountPaise: 5000, autoApply: true });
    const c2 = baseCoupon({ id: 'c2', code: 'BIG80', type: 'FIXED', value: 80, maxDiscountPaise: null, autoApply: true });
    const c3 = baseCoupon({ id: 'c3', code: 'MANUAL200', type: 'FIXED', value: 200, maxDiscountPaise: null, autoApply: false });
    const ctx = {
      orderAmountPaise: 50000,
      grandTotalBeforeCouponPaise: 50000,
      customerUsedCount: 0,
      isFirstOrderEligible: true,
      isAuthenticated: true,
    };
    const picked = selectBestAutoApplyCoupon(
      [c1, c2, c3].map((coupon) => ({
        coupon,
        evaluation: evaluateCouponEligibility(coupon, ctx),
      })),
    );
    expect(picked?.coupon.code).toBe('BIG80');
  });

  it('splits discount across items with exact paise sum (largest-remainder)', () => {
    const splits = allocateCouponDiscountAcrossItems(
      [{ totalPricePaise: 10000 }, { totalPricePaise: 10000 }, { totalPricePaise: 10000 }],
      100,
    );
    expect(splits).toEqual([34, 33, 33]);
    expect(splits.reduce((a, b) => a + b, 0)).toBe(100);

    const unequal = allocateCouponDiscountAcrossItems(
      [{ totalPricePaise: 30000 }, { totalPricePaise: 20000 }],
      5000,
    );
    expect(unequal).toEqual([3000, 2000]);
  });

  it('calculates GST on post-coupon subtotal while keeping free-delivery threshold pre-coupon', () => {
    const delivery = { deliveryFeeEnabled: true, freeDeliveryThreshold: 499, deliveryFee: 49 };
    const tax = { gstEnabled: true, gstPercentage: 10, gstAppliesToDelivery: false };
    // Rs 500 cart with Rs 50 coupon -> still free delivery, GST = 10% of Rs 450 = Rs 45, total = Rs 495
    const fees = calculateFeesHelper(500, delivery, tax, false, 'UPI', {}, 50);
    expect(fees.deliveryFee).toBe(0);
    expect(fees.gstAmount).toBe(45);
    expect(fees.grandTotal).toBe(495);
    expect(fees.couponDiscount).toBe(50);

    // Very small order keeps grandTotal >= Rs 1 when coupon applies
    const tiny = calculateFeesHelper(20, { deliveryFeeEnabled: false }, { gstEnabled: false }, false, 'UPI', {}, 20);
    expect(tiny.grandTotal).toBe(1);
  });

  it('qualifying FIRST_ORDER filter excludes CANCELLED/RTO/failed PENDING but keeps RETURNED', () => {
    const where = buildQualifyingOrderWhere();
    expect(where.orderStatus.notIn).toEqual(
      expect.arrayContaining(['CANCELLED', 'RTO_INITIATED', 'RTO_IN_TRANSIT', 'RTO_DELIVERED']),
    );
    expect(where.orderStatus.notIn).not.toContain('RETURNED');
    expect(where.orderStatus.notIn).not.toContain('RETURN_INITIATED');
  });
});
