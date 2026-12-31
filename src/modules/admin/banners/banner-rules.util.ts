import {
  formatIstShortDate,
  formatRupeesCompact,
  numericCouponValue,
  rupeesToPaise,
} from '../../coupons/coupons-rules.util';

export type BannerKind = 'COUPON' | 'IMAGE';
export type BannerTheme = 'ORANGE' | 'CREAM' | 'NAVY';
export type BannerTextAlign = 'LEFT' | 'CENTER' | 'RIGHT';
export type BannerTextTone = 'LIGHT' | 'DARK';
export type BannerStatus = 'ACTIVE' | 'SCHEDULED' | 'EXPIRED' | 'OFF';

/**
 * Accepts only safe internal KickAt routes (single leading `/`, not `//`)
 * or `https://` URLs. Rejects `javascript:`, `data:`, `http://`, protocol-relative `//`, etc.
 */
export function isSafeBannerLink(raw?: string | null): boolean {
  if (!raw) return true;
  const trimmed = String(raw).trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('/')) {
    return !trimmed.startsWith('//') && !/[\r\n]/.test(trimmed);
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function sanitizeBannerLink(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  return isSafeBannerLink(trimmed) ? trimmed : null;
}

export function computeBannerStatus(
  banner: {
    isActive: boolean;
    startsAt?: Date | string | null;
    endsAt?: Date | string | null;
  },
  now: Date = new Date(),
): BannerStatus {
  if (!banner.isActive) return 'OFF';
  const startsAt = banner.startsAt ? new Date(banner.startsAt) : null;
  const endsAt = banner.endsAt ? new Date(banner.endsAt) : null;
  if (startsAt && now.getTime() < startsAt.getTime()) return 'SCHEDULED';
  if (endsAt && now.getTime() > endsAt.getTime()) return 'EXPIRED';
  return 'ACTIVE';
}

export function isCouponLiveForBanner(
  coupon: any,
  now: Date = new Date(),
): boolean {
  if (!coupon) return false;
  if (coupon.isArchived || !coupon.isActive) return false;
  // Never expose hidden coupons via homepage banners
  if (!coupon.showInList) return false;
  if (coupon.startsAt && now.getTime() < new Date(coupon.startsAt).getTime()) return false;
  if (coupon.endsAt && now.getTime() > new Date(coupon.endsAt).getTime()) return false;
  if (
    coupon.totalUsageLimit !== null &&
    coupon.totalUsageLimit !== undefined &&
    Number(coupon.usedCount || 0) >= Number(coupon.totalUsageLimit)
  ) {
    return false;
  }
  return true;
}

export function isBannerLiveNow(banner: any, now: Date = new Date()): boolean {
  if (computeBannerStatus(banner, now) !== 'ACTIVE') return false;
  if (banner.bannerKind === 'COUPON') {
    return isCouponLiveForBanner(banner.coupon, now);
  }
  return Boolean(banner.imageUrl || banner.mobileImageUrl);
}

export function buildCouponOfferCopy(coupon: any): {
  discountText: string;
  audienceText: string | null;
  conditions: string[];
  autoApplyText: string | null;
  fullSentence: string;
  announcementText: string;
  endDateText: string | null;
} {
  const val = numericCouponValue(coupon.value);
  const isPercent = coupon.type === 'PERCENT';
  const pctText = Number.isInteger(val) ? String(val) : val.toFixed(1);
  const discountText = isPercent
    ? `${pctText}% OFF`
    : `Rs ${formatRupeesCompact(rupeesToPaise(val))} OFF`;

  const audienceText =
    coupon.audience === 'FIRST_ORDER' ? 'your first order' : null;

  const conditions: string[] = [];
  if (isPercent && coupon.maxDiscountPaise !== null && coupon.maxDiscountPaise !== undefined) {
    conditions.push(`up to Rs ${formatRupeesCompact(coupon.maxDiscountPaise)}`);
  }
  if (coupon.minOrderPaise && Number(coupon.minOrderPaise) > 0) {
    conditions.push(`on orders over Rs ${formatRupeesCompact(coupon.minOrderPaise)}`);
  }

  const autoApplyText = coupon.autoApply
    ? 'Applied automatically at checkout'
    : null;

  const parts: string[] = [`Get ${discountText}`];
  if (audienceText) parts.push(audienceText);
  let fullSentence = parts.join(' ');
  if (conditions.length > 0) {
    fullSentence += `, ${conditions.join(' ')}`;
  }

  const announcementText = `${fullSentence} • Use ${coupon.code}`;
  const endDateText = coupon.endsAt ? `Ends ${formatIstShortDate(coupon.endsAt)}` : null;

  return {
    discountText,
    audienceText,
    conditions,
    autoApplyText,
    fullSentence,
    announcementText,
    endDateText,
  };
}

export interface PublicBannerPayload {
  id: string;
  bannerKind: BannerKind;
  heading: string | null;
  subtext: string | null;
  buttonText: string | null;
  imageUrl: string | null;
  mobileImageUrl: string | null;
  imageAlt: string | null;
  linkUrl: string | null;
  theme: BannerTheme;
  textAlign: BannerTextAlign;
  textTone: BannerTextTone;
  imageOnly: boolean;
  order: number;
  startsAt: string | null;
  endsAt: string | null;
  coupon: null | {
    code: string;
    title: string;
    audience: 'EVERYONE' | 'FIRST_ORDER';
    autoApply: boolean;
    discountText: string;
    audienceText: string | null;
    conditions: string[];
    autoApplyText: string | null;
    fullSentence: string;
    announcementText: string;
    endDateText: string | null;
    endsAt: string | null;
  };
}

/**
 * Strips all private/admin fields and builds safe non-personal banner JSON
 * suitable for Redis/CDN caching.
 */
export function serializePublicBanner(banner: any): PublicBannerPayload {
  const isCoupon = banner.bannerKind === 'COUPON' && banner.coupon;
  const copy = isCoupon ? buildCouponOfferCopy(banner.coupon) : null;

  return {
    id: banner.id,
    bannerKind: isCoupon ? 'COUPON' : 'IMAGE',
    heading: banner.heading || null,
    subtext: banner.subtext || null,
    buttonText: banner.buttonText || null,
    imageUrl: banner.imageUrl || null,
    mobileImageUrl: banner.mobileImageUrl || null,
    imageAlt: banner.imageAlt || banner.heading || banner.title || null,
    linkUrl: sanitizeBannerLink(banner.linkUrl) || '/shop',
    theme:
      banner.theme === 'CREAM' || banner.theme === 'NAVY'
        ? banner.theme
        : 'ORANGE',
    textAlign:
      banner.textAlign === 'CENTER' || banner.textAlign === 'RIGHT'
        ? banner.textAlign
        : 'LEFT',
    textTone: banner.textTone === 'DARK' ? 'DARK' : 'LIGHT',
    imageOnly: Boolean(banner.imageOnly),
    order: Number(banner.order || 0),
    startsAt: banner.startsAt ? new Date(banner.startsAt).toISOString() : null,
    endsAt: banner.endsAt ? new Date(banner.endsAt).toISOString() : null,
    coupon: isCoupon && copy
      ? {
          code: banner.coupon.code,
          title: banner.coupon.title,
          audience:
            banner.coupon.audience === 'FIRST_ORDER' ? 'FIRST_ORDER' : 'EVERYONE',
          autoApply: Boolean(banner.coupon.autoApply),
          ...copy,
          endsAt: banner.coupon.endsAt
            ? new Date(banner.coupon.endsAt).toISOString()
            : null,
        }
      : null,
  };
}

export function deriveAvifSiblingUrl(webpUrl?: string | null): string | null {
  if (!webpUrl || typeof webpUrl !== 'string') return null;
  if (/\.webp(\?.*)?$/i.test(webpUrl)) {
    return webpUrl.replace(/\.webp(\?.*)?$/i, '.avif$1');
  }
  return null;
}
