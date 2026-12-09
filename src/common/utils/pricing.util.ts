export interface PriceableItem {
  price: number;
  discountPrice?: number | null;
  vipPrice?: number | null;
}

/**
 * Resolves the regular (non-VIP) selling price for a product or variant.
 * Falls back to `price` (MRP) when `discountPrice` is absent or non-positive.
 */
export function resolveRegularSellingPrice(item: PriceableItem): number {
  if (
    item.discountPrice !== null &&
    item.discountPrice !== undefined &&
    item.discountPrice > 0
  ) {
    return item.discountPrice;
  }
  return item.price;
}

/**
 * Resolves the authoritative unit price for a customer.
 * Only verified VIP customers (`isVip === true`) receive `vipPrice` when set (> 0).
 */
export function resolveEffectiveUnitPrice(
  item: PriceableItem,
  isVip: boolean,
): number {
  if (
    isVip &&
    item.vipPrice !== null &&
    item.vipPrice !== undefined &&
    item.vipPrice > 0
  ) {
    return item.vipPrice;
  }
  return resolveRegularSellingPrice(item);
}

/**
 * Strips `vipPrice` from a product (and its variants) when the caller is not
 * an authenticated VIP customer so non-VIP members never receive VIP pricing.
 */
export function sanitizeProductForCustomer<T extends Record<string, any>>(
  product: T,
  isVip: boolean,
): T {
  if (!product || typeof product !== 'object' || isVip) {
    return product;
  }

  const clone: Record<string, any> = { ...product };
  if ('vipPrice' in clone) {
    delete clone.vipPrice;
  }

  if (Array.isArray(clone.variants)) {
    clone.variants = clone.variants.map((variant: Record<string, any>) => {
      if (!variant || typeof variant !== 'object') return variant;
      const vClone: Record<string, any> = { ...variant };
      if ('vipPrice' in vClone) {
        delete vClone.vipPrice;
      }
      return vClone;
    });
  }

  return clone as T;
}

/**
 * Strips `vipPrice` from a list of products when `!isVip`.
 */
export function sanitizeProductsForCustomer<T extends Record<string, any>>(
  products: T[],
  isVip: boolean,
): T[] {
  if (!Array.isArray(products) || isVip) {
    return products;
  }
  return products.map((p) => sanitizeProductForCustomer(p, isVip));
}
