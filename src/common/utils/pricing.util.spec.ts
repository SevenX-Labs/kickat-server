import {
  resolveEffectiveUnitPrice,
  resolveRegularSellingPrice,
  sanitizeProductForCustomer,
  sanitizeProductsForCustomer,
} from './pricing.util';

describe('Pricing Utility & VIP Access', () => {
  const sampleProduct = {
    id: 'prod-1',
    name: 'Premium Dog Kibble',
    price: 999,
    discountPrice: 799,
    vipPrice: 649,
    variants: [
      { id: 'var-1', name: '1kg', price: 999, discountPrice: 799, vipPrice: 649 },
      { id: 'var-2', name: '5kg', price: 2999, discountPrice: null, vipPrice: 2499 },
    ],
  };

  it('resolves regular selling price falling back to MRP when discountPrice is absent', () => {
    expect(resolveRegularSellingPrice({ price: 999, discountPrice: 799 })).toBe(799);
    expect(resolveRegularSellingPrice({ price: 999, discountPrice: null })).toBe(999);
  });

  it('applies vipPrice ONLY when isVip is true and vipPrice > 0', () => {
    expect(resolveEffectiveUnitPrice(sampleProduct, true)).toBe(649);
    expect(resolveEffectiveUnitPrice(sampleProduct, false)).toBe(799);
    expect(
      resolveEffectiveUnitPrice({ price: 999, discountPrice: 799, vipPrice: null }, true),
    ).toBe(799);
  });

  it('strips vipPrice from product and variants when isVip is false', () => {
    const sanitized = sanitizeProductForCustomer(sampleProduct, false);
    expect('vipPrice' in sanitized).toBe(false);
    expect(sanitized.variants.every((v) => !('vipPrice' in v))).toBe(true);
    // Original object remains intact
    expect(sampleProduct.vipPrice).toBe(649);
  });

  it('preserves vipPrice for VIP members', () => {
    const [result] = sanitizeProductsForCustomer([sampleProduct], true);
    expect(result.vipPrice).toBe(649);
    expect(result.variants[0].vipPrice).toBe(649);
    expect(result.variants[1].vipPrice).toBe(2499);
  });
});
