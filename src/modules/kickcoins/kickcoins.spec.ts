import {
  DEFAULT_KICKCOINS_SETTINGS,
  buildTierBuckets,
  calculatePartialReturnCoinShare,
  calculateUsableCoins,
  computeReturnedCoinExpiry,
  findTierForOrderAmount,
  rollScratchCardCoins,
  rupeesToPaise,
  validateKickCoinsSettings,
} from './kickcoins-rules.util';
import { resolveEffectiveUnitPrice } from '../../common/utils/pricing.util';

describe('KickCoins rules engine', () => {
  const enabledSettings = {
    ...DEFAULT_KICKCOINS_SETTINGS,
    enabled: true,
  };

  it('defaults to switched OFF and valid settings', () => {
    expect(DEFAULT_KICKCOINS_SETTINGS.enabled).toBe(false);
    expect(validateKickCoinsSettings(DEFAULT_KICKCOINS_SETTINGS)).toEqual([]);
  });

  it('validates invalid chances sum, non-multiple-of-10 coins, and overlapping ranges', () => {
    expect(
      validateKickCoinsSettings({
        ...enabledSettings,
        chances: { lowPct: 50, midPct: 20, highPct: 10, maxPct: 5 },
      }).length,
    ).toBeGreaterThan(0);

    expect(
      validateKickCoinsSettings({
        ...enabledSettings,
        maxCoinsPerOrder: 105,
      }).length,
    ).toBeGreaterThan(0);

    expect(
      validateKickCoinsSettings({
        ...enabledSettings,
        tiers: [
          { minOrderRupees: 1, maxOrderRupees: 300, minCoins: 10, maxCoins: 40 },
          { minOrderRupees: 250, maxOrderRupees: null, minCoins: 10, maxCoins: 80 },
        ],
      }).length,
    ).toBeGreaterThan(0);
  });

  describe('range boundaries', () => {
    const cases: Array<[number, number | null]> = [
      [0.99, null],
      [1, 40],
      [199.99, 40],
      [200, 80],
      [499.99, 80],
      [500, 150],
      [999.99, 150],
      [1000, 500],
      [1499.99, 500],
      [1500, 1000],
      [5000, 1000],
    ];

    it.each(cases)('order Rs %s maps to max %s coins', (rupees, expectedMax) => {
      const tier = findTierForOrderAmount(rupeesToPaise(rupees), enabledSettings.tiers);
      expect(tier?.maxCoins ?? null).toBe(expectedMax);
    });
  });

  it('produces clean multiple-of-10 buckets for every default tier', () => {
    for (const tier of enabledSettings.tiers) {
      const b = buildTierBuckets(tier);
      for (const list of [b.low, b.mid, b.high, b.max]) {
        expect(list.length).toBeGreaterThan(0);
        for (const v of list) {
          expect(v % 10).toBe(0);
          expect(v).toBeGreaterThanOrEqual(tier.minCoins);
          expect(v).toBeLessThanOrEqual(tier.maxCoins);
        }
      }
      expect(b.max).toEqual([tier.maxCoins]);
    }
  });

  it('rolls exact probability buckets including 0.5% max and 6-month 1000-coin cap', () => {
    const topTier = enabledSettings.tiers[4];
    // roll=9950 -> 99.5%..100% = exact max (1000)
    const maxHit = rollScratchCardCoins(topTier, enabledSettings.chances, {
      rngInt: (maxEx) => (maxEx === 10000 ? 9950 : 0),
    });
    expect(maxHit.bucket).toBe('max');
    expect(maxHit.coins).toBe(1000);
    expect(maxHit.cappedBySixMonthLimit).toBe(false);

    // Same roll after reaching 2x 1000-coin awards in 6 months -> capped at 500
    const capped = rollScratchCardCoins(topTier, enabledSettings.chances, {
      sixMonthCapReached: true,
      sixMonthFallbackCap: 500,
      rngInt: (maxEx) => (maxEx === 10000 ? 9950 : 0),
    });
    expect(capped.coins).toBe(500);
    expect(capped.cappedBySixMonthLimit).toBe(true);

    // 30-day cancel-and-reorder anti-cheat cap
    const ac = rollScratchCardCoins(topTier, enabledSettings.chances, {
      antiCheatMaxCoins: 120,
      rngInt: (maxEx) => (maxEx === 10000 ? 9950 : 0),
    });
    expect(ac.coins).toBe(120);
    expect(ac.cappedByAntiCheat).toBe(true);
  });

  describe('required redemption matrix (orders 182, 300, 500, 519, 800, 1000, 2000 x balances 10, 300, 1000, 5000)', () => {
    const orders = [
      { amount: 182, cap: 180 },
      { amount: 300, cap: 300 },
      { amount: 500, cap: 500 },
      { amount: 519, cap: 510 },
      { amount: 800, cap: 800 },
      { amount: 1000, cap: 1000 },
      { amount: 2000, cap: 1000 },
    ];
    const balances = [10, 300, 1000, 5000];

    for (const o of orders) {
      for (const bal of balances) {
        it(`order Rs ${o.amount} with ${bal} coins`, () => {
          const expected = Math.min(bal, o.cap);
          const res = calculateUsableCoins({
            usableBalance: bal,
            orderAmountPaise: rupeesToPaise(o.amount),
            grandTotalBeforeCoinsPaise: rupeesToPaise(o.amount),
            settings: enabledSettings,
          });
          expect(res.maxUsableCoins).toBe(expected);
          expect(res.maxUsableCoins % 10).toBe(0);
          expect(res.discountRupees).toBe(expected / 10);
          expect(res.finalPayablePaise).toBeGreaterThanOrEqual(100);
        });
      }
    }
  });

  it('keeps final payable >= Rs 1, blocks on coupon or switch OFF, and keeps VIP untouched', () => {
    // Payable clamp
    const tiny = calculateUsableCoins({
      usableBalance: 1000,
      orderAmountPaise: 50000,
      grandTotalBeforeCoinsPaise: 500, // Rs 5 payable before coins
      settings: enabledSettings,
    });
    expect(tiny.finalPayablePaise).toBeGreaterThanOrEqual(100);
    expect(tiny.maxUsableCoins).toBe(40); // Rs 4 off -> Rs 1 left

    // Coupon active blocks coins
    const coupon = calculateUsableCoins({
      usableBalance: 1000,
      orderAmountPaise: 50000,
      grandTotalBeforeCoinsPaise: 50000,
      settings: enabledSettings,
      hasActiveCoupon: true,
    });
    expect(coupon.eligible).toBe(false);
    expect(coupon.blockedReason).toBe('COUPON_ACTIVE');

    // Switch OFF blocks coins
    const off = calculateUsableCoins({
      usableBalance: 1000,
      orderAmountPaise: 50000,
      grandTotalBeforeCoinsPaise: 50000,
      settings: DEFAULT_KICKCOINS_SETTINGS,
    });
    expect(off.eligible).toBe(false);
    expect(off.blockedReason).toBe('DISABLED');

    // VIP pricing remains completely unchanged
    expect(resolveEffectiveUnitPrice({ price: 499, discountPrice: 249, vipPrice: 236 }, true)).toBe(236);
    expect(resolveEffectiveUnitPrice({ price: 499, discountPrice: 249, vipPrice: 236 }, false)).toBe(249);
  });

  it('computes partial return coin share in multiples of 10 and returned expiry >= 7 days', () => {
    expect(
      calculatePartialReturnCoinShare({
        coinsUsedTotal: 500,
        coinsAlreadyReturned: 0,
        orderAmountPaise: 100000,
        returnedItemsAmountPaise: 33300,
        isFullReturn: false,
      }),
    ).toBe(160); // 166.5 -> floor to 10 = 160

    const now = new Date('2026-12-31T00:00:00.000Z');
    const expiredLot = new Date('2026-12-20T00:00:00.000Z');
    const laterLot = new Date('2027-01-25T00:00:00.000Z');
    expect(computeReturnedCoinExpiry(expiredLot, 7, now).toISOString()).toBe('2027-01-07T00:00:00.000Z');
    expect(computeReturnedCoinExpiry(laterLot, 7, now).toISOString()).toBe('2027-01-25T00:00:00.000Z');
  });
});

