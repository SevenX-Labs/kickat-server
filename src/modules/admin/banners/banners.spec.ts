import {
  buildCouponOfferCopy,
  computeBannerStatus,
  isBannerLiveNow,
  isCouponLiveForBanner,
  isSafeBannerLink,
  serializePublicBanner,
} from './banner-rules.util';

const now = new Date('2027-01-15T10:00:00Z');

const baseCoupon = (overrides: Partial<any> = {}) => ({
  id: 'cp-1',
  code: 'KICKAT10',
  title: 'First order offer',
  type: 'PERCENT',
  value: 10,
  maxDiscountPaise: 5000,
  minOrderPaise: 0,
  audience: 'FIRST_ORDER',
  autoApply: true,
  totalUsageLimit: null,
  usedCount: 0,
  startsAt: null,
  endsAt: new Date('2027-01-31T18:29:59Z'),
  showInList: true,
  isActive: true,
  isArchived: false,
  ...overrides,
});

const baseBanner = (overrides: Partial<any> = {}) => ({
  id: 'b-1',
  title: 'Main Promo',
  internalName: 'Main Promo',
  bannerKind: 'COUPON',
  couponId: 'cp-1',
  coupon: baseCoupon(),
  theme: 'ORANGE',
  heading: 'Welcome Offer',
  subtext: null,
  buttonText: 'Shop Now',
  imageUrl: null,
  mobileImageUrl: null,
  imageAlt: null,
  textAlign: 'LEFT',
  textTone: 'LIGHT',
  imageOnly: false,
  linkUrl: '/shop',
  isActive: true,
  order: 0,
  startsAt: new Date('2027-01-01T00:00:00Z'),
  endsAt: new Date('2027-02-01T00:00:00Z'),
  ...overrides,
});

describe('Banner rules', () => {
  it('validates safe links and rejects unsafe schemes', () => {
    expect(isSafeBannerLink('/shop')).toBe(true);
    expect(isSafeBannerLink('/category/dog')).toBe(true);
    expect(isSafeBannerLink('https://kickat.in/shop')).toBe(true);
    expect(isSafeBannerLink('javascript:alert(1)')).toBe(false);
    expect(isSafeBannerLink('data:text/html,hi')).toBe(false);
    expect(isSafeBannerLink('http://insecure.example')).toBe(false);
    expect(isSafeBannerLink('//evil.example')).toBe(false);
  });

  it('computes banner statuses (ACTIVE, SCHEDULED, EXPIRED, OFF)', () => {
    expect(computeBannerStatus(baseBanner(), now)).toBe('ACTIVE');
    expect(computeBannerStatus(baseBanner({ isActive: false }), now)).toBe('OFF');
    expect(
      computeBannerStatus(
        baseBanner({ startsAt: new Date('2027-02-01T00:00:00Z'), endsAt: new Date('2027-03-01T00:00:00Z') }),
        now,
      ),
    ).toBe('SCHEDULED');
    expect(
      computeBannerStatus(
        baseBanner({ endsAt: new Date('2027-01-10T00:00:00Z') }),
        now,
      ),
    ).toBe('EXPIRED');
  });

  it('hides coupon banners when coupon is hidden, off, archived, expired, or fully used', () => {
    expect(isBannerLiveNow(baseBanner(), now)).toBe(true);
    expect(isCouponLiveForBanner(baseCoupon({ showInList: false }), now)).toBe(false);
    expect(isCouponLiveForBanner(baseCoupon({ isActive: false }), now)).toBe(false);
    expect(isCouponLiveForBanner(baseCoupon({ isArchived: true }), now)).toBe(false);
    expect(isCouponLiveForBanner(baseCoupon({ endsAt: new Date('2027-01-01T00:00:00Z') }), now)).toBe(false);
    expect(isCouponLiveForBanner(baseCoupon({ totalUsageLimit: 10, usedCount: 10 }), now)).toBe(false);
  });

  it('generates automatic coupon copy for PERCENT and FIXED with ₹ and hides auto-apply line when off', () => {
    const pct = buildCouponOfferCopy(baseCoupon());
    expect(pct.fullSentence).toBe('Get 10% OFF your first order, up to ₹50');
    expect(pct.announcementText).toBe('Get 10% OFF your first order, up to ₹50 • Use KICKAT10');
    expect(pct.autoApplyText).toBe('Applied automatically at checkout');

    const fixed = buildCouponOfferCopy(
      baseCoupon({
        code: 'FLAT50',
        type: 'FIXED',
        value: 50,
        maxDiscountPaise: null,
        minOrderPaise: 49900,
        audience: 'EVERYONE',
        autoApply: false,
      }),
    );
    expect(fixed.fullSentence).toBe('Get ₹50 OFF, on orders over ₹499');
    expect(fixed.autoApplyText).toBeNull();
  });

  it('tracks desktop and mobile imageUrl separately on IMAGE banners', () => {
    const imgBanner = baseBanner({
      bannerKind: 'IMAGE',
      couponId: null,
      coupon: null,
      imageUrl: 'https://cdn.kickat.in/banners/desktop-3x1.webp',
      mobileImageUrl: 'https://cdn.kickat.in/banners/mobile-4x3.webp',
    });
    expect(isBannerLiveNow(imgBanner, now)).toBe(true);
    expect(serializePublicBanner(imgBanner).imageUrl).toBe('https://cdn.kickat.in/banners/desktop-3x1.webp');
    expect(serializePublicBanner(imgBanner).mobileImageUrl).toBe('https://cdn.kickat.in/banners/mobile-4x3.webp');
  });

  it('serializes unsafe links back to /shop and strips private fields', () => {
    const serialized = serializePublicBanner(baseBanner({ linkUrl: 'javascript:alert(1)' }));
    expect(serialized.linkUrl).toBe('/shop');
    expect((serialized as any).internalName).toBeUndefined();
    expect(serialized.coupon?.code).toBe('KICKAT10');
  });
});
