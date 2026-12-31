import { randomInt } from 'crypto';

/** 10 KickCoins = Rs 1 = 100 paise -> 1 coin = 10 paise. */
export const PAISE_PER_COIN = 10;
export const COINS_PER_RUPEE = 10;
export const COIN_STEP = 10;
export const MIN_PAYABLE_PAISE = 100; // Rs 1

export interface KickCoinTier {
  /** Inclusive lower bound in rupees. */
  minOrderRupees: number;
  /** Exclusive upper bound in rupees; null means no upper bound (e.g. Rs 1500+). */
  maxOrderRupees: number | null;
  /** Minimum coins awarded (multiple of 10). */
  minCoins: number;
  /** Maximum coins awarded (multiple of 10). */
  maxCoins: number;
}

export interface KickCoinChances {
  /** Up to 30% of max (default 70%). */
  lowPct: number;
  /** 31% to 60% of max (default 25%). */
  midPct: number;
  /** 61% to 99% of max (default 4.5%). */
  highPct: number;
  /** Exact max (default 0.5%). */
  maxPct: number;
}

export interface KickCoinsSettings {
  /** OFF by default behind admin switch. */
  enabled: boolean;
  /** ISO date string when feature launched; no cards issued for orders placed before this. */
  launchedAt: string | null;
  /** Editable scratch card earning ranges. */
  tiers: KickCoinTier[];
  /** Probability weights summing to 100. */
  chances: KickCoinChances;
  /** Max percent of orderAmount usable via coins (default 10). */
  redeemPercent: number;
  /** Overall maximum coins per order (default 1000 = Rs 100). */
  maxCoinsPerOrder: number;
  /** Unscratched card expiry in days (default 7). */
  cardExpiryDays: number;
  /** Days after becoming usable before coins expire (default 30). */
  coinExpiryDays: number;
  /** Minimum days granted on returned coins (default 7). */
  returnedCoinMinDays: number;
  /** Max times a customer can receive 1000 coins in 6 months (default 2). */
  thousandCoinLimitCount: number;
  /** Rolling window for the 1000-coin limit in days (default 180). */
  thousandCoinWindowDays: number;
  /** Cap applied after hitting the 6-month limit (default 500). */
  thousandCoinFallbackCap: number;
  /** Rolling window for cancel-and-reorder anti-cheat in days (default 30). */
  antiCheatWindowDays: number;
}

export const DEFAULT_KICKCOINS_SETTINGS: KickCoinsSettings = {
  enabled: false,
  launchedAt: null,
  tiers: [
    { minOrderRupees: 1, maxOrderRupees: 200, minCoins: 10, maxCoins: 40 },
    { minOrderRupees: 200, maxOrderRupees: 500, minCoins: 10, maxCoins: 80 },
    { minOrderRupees: 500, maxOrderRupees: 1000, minCoins: 10, maxCoins: 150 },
    { minOrderRupees: 1000, maxOrderRupees: 1500, minCoins: 10, maxCoins: 500 },
    { minOrderRupees: 1500, maxOrderRupees: null, minCoins: 10, maxCoins: 1000 },
  ],
  chances: {
    lowPct: 70,
    midPct: 25,
    highPct: 4.5,
    maxPct: 0.5,
  },
  redeemPercent: 10,
  maxCoinsPerOrder: 1000,
  cardExpiryDays: 7,
  coinExpiryDays: 30,
  returnedCoinMinDays: 7,
  thousandCoinLimitCount: 2,
  thousandCoinWindowDays: 180,
  thousandCoinFallbackCap: 500,
  antiCheatWindowDays: 30,
};

export function rupeesToPaise(rupees: number): number {
  return Math.max(0, Math.round((Number(rupees) || 0) * 100));
}

export function paiseToRupees(paise: number): number {
  return Math.round(Number(paise) || 0) / 100;
}

export function coinsToPaise(coins: number): number {
  return Math.round(Number(coins) || 0) * PAISE_PER_COIN;
}

export function coinsToRupees(coins: number): number {
  return coinsToPaise(coins) / 100;
}

export function floorToCoinStep(coins: number): number {
  const n = Math.floor(Number(coins) || 0);
  if (n <= 0) return 0;
  return Math.floor(n / COIN_STEP) * COIN_STEP;
}

export function roundToCoinStepInRange(
  value: number,
  minCoins: number,
  maxCoins: number,
): number {
  const min = Math.max(COIN_STEP, Math.ceil(minCoins / COIN_STEP) * COIN_STEP);
  const max = Math.max(min, Math.floor(maxCoins / COIN_STEP) * COIN_STEP);
  const rounded = Math.round(value / COIN_STEP) * COIN_STEP;
  return Math.min(max, Math.max(min, rounded));
}

export function normalizeKickCoinsSettings(raw: any): KickCoinsSettings {
  if (!raw || typeof raw !== 'object') {
    return {
      ...DEFAULT_KICKCOINS_SETTINGS,
      tiers: DEFAULT_KICKCOINS_SETTINGS.tiers.map((t) => ({ ...t })),
      chances: { ...DEFAULT_KICKCOINS_SETTINGS.chances },
    };
  }
  const tiers =
    Array.isArray(raw.tiers) && raw.tiers.length > 0
      ? raw.tiers.map((t: any) => ({
          minOrderRupees: Number(t.minOrderRupees ?? 1),
          maxOrderRupees:
            t.maxOrderRupees === null || t.maxOrderRupees === undefined || t.maxOrderRupees === ''
              ? null
              : Number(t.maxOrderRupees),
          minCoins: Number(t.minCoins ?? 10),
          maxCoins: Number(t.maxCoins ?? 40),
        }))
      : DEFAULT_KICKCOINS_SETTINGS.tiers.map((t) => ({ ...t }));

  const chances = raw.chances
    ? {
        lowPct: Number(raw.chances.lowPct ?? 70),
        midPct: Number(raw.chances.midPct ?? 25),
        highPct: Number(raw.chances.highPct ?? 4.5),
        maxPct: Number(raw.chances.maxPct ?? 0.5),
      }
    : { ...DEFAULT_KICKCOINS_SETTINGS.chances };

  return {
    enabled: Boolean(raw.enabled),
    launchedAt: typeof raw.launchedAt === 'string' && raw.launchedAt ? raw.launchedAt : null,
    tiers,
    chances,
    redeemPercent: Number(raw.redeemPercent ?? DEFAULT_KICKCOINS_SETTINGS.redeemPercent),
    maxCoinsPerOrder: Number(raw.maxCoinsPerOrder ?? DEFAULT_KICKCOINS_SETTINGS.maxCoinsPerOrder),
    cardExpiryDays: Number(raw.cardExpiryDays ?? DEFAULT_KICKCOINS_SETTINGS.cardExpiryDays),
    coinExpiryDays: Number(raw.coinExpiryDays ?? DEFAULT_KICKCOINS_SETTINGS.coinExpiryDays),
    returnedCoinMinDays: Number(raw.returnedCoinMinDays ?? DEFAULT_KICKCOINS_SETTINGS.returnedCoinMinDays),
    thousandCoinLimitCount: Number(raw.thousandCoinLimitCount ?? DEFAULT_KICKCOINS_SETTINGS.thousandCoinLimitCount),
    thousandCoinWindowDays: Number(raw.thousandCoinWindowDays ?? DEFAULT_KICKCOINS_SETTINGS.thousandCoinWindowDays),
    thousandCoinFallbackCap: Number(raw.thousandCoinFallbackCap ?? DEFAULT_KICKCOINS_SETTINGS.thousandCoinFallbackCap),
    antiCheatWindowDays: Number(raw.antiCheatWindowDays ?? DEFAULT_KICKCOINS_SETTINGS.antiCheatWindowDays),
  };
}

export function validateKickCoinsSettings(settings: KickCoinsSettings): string[] {
  const errors: string[] = [];

  if (!Array.isArray(settings.tiers) || settings.tiers.length === 0) {
    errors.push('At least one scratch card range is required.');
  } else {
    const sorted = [...settings.tiers].sort((a, b) => a.minOrderRupees - b.minOrderRupees);
    for (let i = 0; i < sorted.length; i++) {
      const t = sorted[i];
      if (!Number.isFinite(t.minOrderRupees) || t.minOrderRupees < 1) {
        errors.push(`Range ${i + 1}: minimum order amount must be at least ₹1.`);
      }
      if (t.maxOrderRupees !== null && (!Number.isFinite(t.maxOrderRupees) || t.maxOrderRupees <= t.minOrderRupees)) {
        errors.push(`Range ${i + 1}: maximum order amount must be greater than minimum.`);
      }
      if (i < sorted.length - 1 && t.maxOrderRupees === null) {
        errors.push(`Range ${i + 1}: only the highest range can have no upper limit.`);
      }
      if (i > 0 && sorted[i - 1].maxOrderRupees !== null && t.minOrderRupees < (sorted[i - 1].maxOrderRupees as number)) {
        errors.push(`Range ${i + 1}: order ranges must not overlap.`);
      }
      if (!Number.isInteger(t.minCoins) || t.minCoins < 10 || t.minCoins % 10 !== 0) {
        errors.push(`Range ${i + 1}: minimum coins must be a multiple of 10 (at least 10).`);
      }
      if (!Number.isInteger(t.maxCoins) || t.maxCoins < t.minCoins || t.maxCoins % 10 !== 0) {
        errors.push(`Range ${i + 1}: maximum coins must be a multiple of 10 and ≥ minimum coins.`);
      }
    }
  }

  const { lowPct, midPct, highPct, maxPct } = settings.chances;
  for (const [k, v] of Object.entries({ lowPct, midPct, highPct, maxPct })) {
    if (!Number.isFinite(v) || v < 0 || v > 100) {
      errors.push(`Chance "${k}" must be between 0 and 100.`);
    }
  }
  const sum = lowPct + midPct + highPct + maxPct;
  if (Math.abs(sum - 100) > 0.01) {
    errors.push(`Chances must add up to 100% (currently ${sum.toFixed(2)}%).`);
  }

  if (!Number.isFinite(settings.redeemPercent) || settings.redeemPercent < 0 || settings.redeemPercent > 100) {
    errors.push('Redeem percent must be between 0 and 100.');
  }
  if (!Number.isInteger(settings.maxCoinsPerOrder) || settings.maxCoinsPerOrder < 10 || settings.maxCoinsPerOrder % 10 !== 0) {
    errors.push('Overall max coins per order must be a multiple of 10 (at least 10).');
  }
  if (!Number.isInteger(settings.cardExpiryDays) || settings.cardExpiryDays < 1 || settings.cardExpiryDays > 365) {
    errors.push('Card expiry days must be between 1 and 365.');
  }
  if (!Number.isInteger(settings.coinExpiryDays) || settings.coinExpiryDays < 1 || settings.coinExpiryDays > 3650) {
    errors.push('Coin expiry days must be between 1 and 3650.');
  }
  if (!Number.isInteger(settings.returnedCoinMinDays) || settings.returnedCoinMinDays < 1 || settings.returnedCoinMinDays > 365) {
    errors.push('Returned coin minimum days must be between 1 and 365.');
  }
  if (!Number.isInteger(settings.thousandCoinLimitCount) || settings.thousandCoinLimitCount < 0 || settings.thousandCoinLimitCount > 100) {
    errors.push('1000-coin limit count must be between 0 and 100.');
  }
  if (!Number.isInteger(settings.thousandCoinWindowDays) || settings.thousandCoinWindowDays < 1 || settings.thousandCoinWindowDays > 3650) {
    errors.push('1000-coin window days must be between 1 and 3650.');
  }
  if (!Number.isInteger(settings.thousandCoinFallbackCap) || settings.thousandCoinFallbackCap < 10 || settings.thousandCoinFallbackCap % 10 !== 0) {
    errors.push('Fallback cap must be a multiple of 10 (at least 10).');
  }
  if (!Number.isInteger(settings.antiCheatWindowDays) || settings.antiCheatWindowDays < 0 || settings.antiCheatWindowDays > 365) {
    errors.push('Anti-cheat window days must be between 0 and 365.');
  }

  return errors;
}

/** Finds the earning tier matching `orderAmountPaise` (returns null if below lowest tier). */
export function findTierForOrderAmount(
  orderAmountPaise: number,
  tiers: KickCoinTier[],
): KickCoinTier | null {
  const sorted = [...tiers].sort((a, b) => a.minOrderRupees - b.minOrderRupees);
  for (const tier of sorted) {
    const minPaise = rupeesToPaise(tier.minOrderRupees);
    const maxPaise = tier.maxOrderRupees === null ? null : rupeesToPaise(tier.maxOrderRupees);
    if (orderAmountPaise >= minPaise && (maxPaise === null || orderAmountPaise < maxPaise)) {
      return tier;
    }
  }
  return null;
}

/**
 * Splits a tier's multiples-of-10 values into the 4 probability buckets:
 *  - low:  up to 30% of max
 *  - mid:  31% to 60% of max
 *  - high: 61% to 99% of max
 *  - max:  the exact max
 * For small ranges (40, 80, 150) guarantees every bucket maps to a clean
 * multiple of 10 inside [minCoins, maxCoins].
 */
export function buildTierBuckets(tier: KickCoinTier): {
  low: number[];
  mid: number[];
  high: number[];
  max: number[];
} {
  const min = Math.max(COIN_STEP, Math.ceil(tier.minCoins / COIN_STEP) * COIN_STEP);
  const max = Math.max(min, Math.floor(tier.maxCoins / COIN_STEP) * COIN_STEP);

  if (min === max) {
    return { low: [min], mid: [min], high: [min], max: [max] };
  }

  const all: number[] = [];
  for (let v = min; v <= max; v += COIN_STEP) {
    all.push(v);
  }

  const lowCap = Math.max(min, Math.floor((max * 0.30) / COIN_STEP) * COIN_STEP);
  const midCap = Math.max(lowCap, Math.floor((max * 0.60) / COIN_STEP) * COIN_STEP);

  let low = all.filter((v) => v <= lowCap && v < max);
  let mid = all.filter((v) => v > lowCap && v <= midCap && v < max);
  let high = all.filter((v) => v > midCap && v < max);

  // Small-range clean fallbacks so every bucket produces valid multiples of 10
  // (e.g., max=40 -> low:[10], mid:[20], high:[30], max:[40]).
  if (low.length === 0) low = [all[0]];
  if (mid.length === 0) {
    mid = [all[Math.min(all.length - 1, Math.max(0, Math.round(max * 0.45 / COIN_STEP) - Math.floor(min / COIN_STEP)))]];
  }
  if (high.length === 0) {
    high = [all[Math.max(0, all.length - 2)]];
  }

  return { low, mid, high, max: [max] };
}

/**
 * Picks a secure random coin award for a tier using `crypto.randomInt`.
 * Optional caps enforce the 6-month 1000-coin limit and 30-day anti-cheat cap.
 */
export function rollScratchCardCoins(
  tier: KickCoinTier,
  chances: KickCoinChances,
  options?: {
    sixMonthCapReached?: boolean;
    sixMonthFallbackCap?: number;
    antiCheatMaxCoins?: number | null;
    rngInt?: (maxExclusive: number) => number;
  },
): {
  coins: number;
  bucket: 'low' | 'mid' | 'high' | 'max';
  cappedBySixMonthLimit: boolean;
  cappedByAntiCheat: boolean;
} {
  const rng = options?.rngInt ?? ((maxEx: number) => randomInt(0, maxEx));
  const buckets = buildTierBuckets(tier);

  // Roll in basis points (0..9999 -> exact 0.01% precision for 4.5% / 0.5%)
  const roll = rng(10000);
  const lowEnd = Math.round(chances.lowPct * 100);
  const midEnd = lowEnd + Math.round(chances.midPct * 100);
  const highEnd = midEnd + Math.round(chances.highPct * 100);

  let bucket: 'low' | 'mid' | 'high' | 'max';
  let pool: number[];
  if (roll < lowEnd) {
    bucket = 'low';
    pool = buckets.low;
  } else if (roll < midEnd) {
    bucket = 'mid';
    pool = buckets.mid;
  } else if (roll < highEnd) {
    bucket = 'high';
    pool = buckets.high;
  } else {
    bucket = 'max';
    pool = buckets.max;
  }

  let coins = pool[rng(pool.length)];
  let cappedBySixMonthLimit = false;
  let cappedByAntiCheat = false;

  if (options?.sixMonthCapReached && tier.maxCoins >= 1000) {
    const fallbackCap = floorToCoinStep(options.sixMonthFallbackCap ?? 500);
    if (fallbackCap > 0 && coins > fallbackCap) {
      coins = fallbackCap;
      cappedBySixMonthLimit = true;
    }
  }

  if (
    options?.antiCheatMaxCoins !== null &&
    options?.antiCheatMaxCoins !== undefined &&
    options.antiCheatMaxCoins >= 0
  ) {
    const acCap = floorToCoinStep(options.antiCheatMaxCoins);
    if (coins > acCap) {
      coins = acCap;
      cappedByAntiCheat = true;
    }
  }

  // Final guarantee: multiple of 10 and inside [0, tier.maxCoins]
  coins = Math.min(floorToCoinStep(tier.maxCoins), Math.max(0, floorToCoinStep(coins)));
  if (coins === 0 && tier.minCoins >= 10 && options?.antiCheatMaxCoins !== 0) {
    coins = COIN_STEP;
  }

  return { coins, bucket, cappedBySixMonthLimit, cappedByAntiCheat };
}

/**
 * Computes maximum usable coins for a checkout/cart order, strictly in integers/paise:
 *  - orderAmountPaise = product subtotal after offers, VIP price, and coupon (no delivery/fees)
 *  - grandTotalBeforeCoinsPaise = payable before coins (includes delivery, GST, COD, extra fee)
 *  - result = lowest of: usableBalance, percentLimit (floored to 10), overallMax,
 *             and payableFloorLimit so final payable >= Rs 1 (100 paise).
 */
export function calculateUsableCoins(params: {
  usableBalance: number;
  orderAmountPaise: number;
  grandTotalBeforeCoinsPaise: number;
  settings: KickCoinsSettings;
  hasActiveCoupon?: boolean;
}): {
  eligible: boolean;
  blockedReason: string | null;
  percentLimitCoins: number;
  overallMaxCoins: number;
  payableCapCoins: number;
  maxUsableCoins: number;
  discountPaise: number;
  discountRupees: number;
  finalPayablePaise: number;
  finalPayableRupees: number;
} {
  const {
    usableBalance,
    orderAmountPaise,
    grandTotalBeforeCoinsPaise,
    settings,
    hasActiveCoupon = false,
  } = params;

  const cleanBalance = Math.max(0, floorToCoinStep(usableBalance));
  const cleanOrderPaise = Math.max(0, Math.round(orderAmountPaise));
  const cleanGrandPaise = Math.max(0, Math.round(grandTotalBeforeCoinsPaise));

  if (!settings.enabled) {
    return {
      eligible: false,
      blockedReason: 'DISABLED',
      percentLimitCoins: 0,
      overallMaxCoins: floorToCoinStep(settings.maxCoinsPerOrder),
      payableCapCoins: 0,
      maxUsableCoins: 0,
      discountPaise: 0,
      discountRupees: 0,
      finalPayablePaise: cleanGrandPaise,
      finalPayableRupees: paiseToRupees(cleanGrandPaise),
    };
  }

  if (hasActiveCoupon) {
    return {
      eligible: false,
      blockedReason: 'COUPON_ACTIVE',
      percentLimitCoins: 0,
      overallMaxCoins: floorToCoinStep(settings.maxCoinsPerOrder),
      payableCapCoins: 0,
      maxUsableCoins: 0,
      discountPaise: 0,
      discountRupees: 0,
      finalPayablePaise: cleanGrandPaise,
      finalPayableRupees: paiseToRupees(cleanGrandPaise),
    };
  }

  // percentLimitPaise = floor(orderAmountPaise * redeemPercent / 100)
  // percentLimitCoins = floor(percentLimitPaise / PAISE_PER_COIN / 10) * 10
  const percentLimitPaise = Math.floor((cleanOrderPaise * settings.redeemPercent) / 100);
  const percentLimitCoins = floorToCoinStep(Math.floor(percentLimitPaise / PAISE_PER_COIN));
  const overallMaxCoins = floorToCoinStep(settings.maxCoinsPerOrder);
  const payableCapCoins =
    cleanGrandPaise > MIN_PAYABLE_PAISE
      ? floorToCoinStep(Math.floor((cleanGrandPaise - MIN_PAYABLE_PAISE) / PAISE_PER_COIN))
      : 0;

  const maxUsableCoins = Math.max(
    0,
    Math.min(cleanBalance, percentLimitCoins, overallMaxCoins, payableCapCoins),
  );
  const discountPaise = coinsToPaise(maxUsableCoins);
  const finalPayablePaise = cleanGrandPaise - discountPaise;

  return {
    eligible: maxUsableCoins > 0,
    blockedReason: maxUsableCoins > 0 ? null : cleanBalance <= 0 ? 'NO_BALANCE' : 'ORDER_LIMIT',
    percentLimitCoins,
    overallMaxCoins,
    payableCapCoins,
    maxUsableCoins,
    discountPaise,
    discountRupees: paiseToRupees(discountPaise),
    finalPayablePaise,
    finalPayableRupees: paiseToRupees(finalPayablePaise),
  };
}

/**
 * Splits a partial return's coin share proportionally to the returned items'
 * share of `orderAmountPaise`, floored to a multiple of 10 (clamped to remaining
 * coins not already returned for this order).
 */
export function calculatePartialReturnCoinShare(params: {
  coinsUsedTotal: number;
  coinsAlreadyReturned: number;
  orderAmountPaise: number;
  returnedItemsAmountPaise: number;
  isFullReturn: boolean;
}): number {
  const remaining = Math.max(0, floorToCoinStep(params.coinsUsedTotal - params.coinsAlreadyReturned));
  if (remaining === 0) return 0;
  if (params.isFullReturn || params.orderAmountPaise <= 0) return remaining;

  const rawShare = Math.floor(
    (params.coinsUsedTotal * Math.max(0, params.returnedItemsAmountPaise)) /
      params.orderAmountPaise,
  );
  return Math.min(remaining, floorToCoinStep(rawShare));
}

export function addDays(base: Date, days: number): Date {
  return new Date(base.getTime() + days * 24 * 60 * 60 * 1000);
}

export function computeReturnedCoinExpiry(
  previousExpiresAt: Date | null | undefined,
  minDays: number,
  now: Date = new Date(),
): Date {
  const minExpiry = addDays(now, Math.max(1, minDays));
  if (!previousExpiresAt) return minExpiry;
  const prev = new Date(previousExpiresAt);
  return prev.getTime() > minExpiry.getTime() ? prev : minExpiry;
}

