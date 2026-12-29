import { StockAlertService } from "../../notifications/stock-alert.service";
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../../common/redis/redis.service';
import { CacheKeys } from '../../../common/redis/cache-keys';
import {
  SiteRefreshService,
  type ChangedProduct,
} from '../../../common/services/site-refresh.service';
import { UploadService } from '../upload/upload.service';
import {
  AdminProductSortEnum,
  AdminProductsQueryDto,
  BulkProductDeleteDto,
  BulkProductStatusDto,
  CreateProductDto,
  UpdateProductDto,
  UpdateProductStatusDto,
  UpdateProductStockDto,
} from './dto/admin-product.dto';
import { ProductStatusEnum, ProductType } from '@prisma/client';
import { Prisma } from '@prisma/client';

/** Prisma allows a save 5 seconds by default, too short for many images and variants */
const SAVE_LIMITS = { maxWait: 10_000, timeout: 20_000 };

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function getCanonicalAttributeKey(attributes?: Record<string, any>): string {
  if (!attributes || typeof attributes !== "object") return "";
  const keys = Object.keys(attributes);
  if (keys.length === 0) return "";
  const sortedKeys = keys.sort();
  const sortedObj: Record<string, string> = {};
  for (const key of sortedKeys) {
    const rawVal = attributes[key];
    if (rawVal === null || rawVal === undefined) {
      throw new BadRequestException(`Attribute value for "${key}" cannot be null or undefined`);
    }
    if (typeof rawVal === "object" || Array.isArray(rawVal)) {
      throw new BadRequestException(`Attribute value for "${key}" cannot be an array or object`);
    }
    const valStr = String(rawVal).trim();
    const keyStr = key.trim();
    if (!keyStr || !valStr) {
      throw new BadRequestException("Attribute key and value cannot be empty");
    }
    sortedObj[keyStr] = valStr;
  }
  return JSON.stringify(sortedObj);
}

function generateDefaultProductSku(name: string): string {
  const clean = (name || '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, '')
    .trim()
    .split(/\s+/)
    .filter((w) => w && !['A', 'AN', 'THE', 'AND', 'FOR', 'WITH', 'OF', 'IN', 'TO'].includes(w));

  let prefix = 'KKT';
  if (clean.length > 0) {
    const effective = clean[0] === 'KICKAT' ? clean.slice(1) : clean;
    if (effective.length >= 2) {
      prefix = `KKT-${effective[0].slice(0, 4)}-${effective[1].slice(0, 4)}`;
    } else if (effective.length === 1) {
      prefix = `KKT-${effective[0].slice(0, 5)}`;
    }
  }
  const randomSuffix = Math.random().toString(36).substring(2, 6).toUpperCase();
  return `${prefix}-${randomSuffix}`;
}

function normalizeVariants(variants?: any[]): any[] | undefined {
  if (!variants || variants.length === 0) return variants;

  const defaultIndices = variants
    .map((v, idx) => (v.isDefault === true ? idx : -1))
    .filter((idx) => idx !== -1);

  if (defaultIndices.length > 1) {
    throw new BadRequestException("Only one variant can be set as default");
  }

  let defaultIdx = defaultIndices.length === 1 ? defaultIndices[0] : 0;

  return variants.map((v, idx) => {
    let rawImages: string[] = [];

    if (Array.isArray(v.images) && v.images.length > 0) {
      const filtered = v.images
        .filter((img: any) => typeof img === "string" && img.trim().length > 0)
        .map((img: string) => String(img).trim());
      rawImages = Array.from(new Set(filtered));
    } else if (v.imageUrl && typeof v.imageUrl === "string" && v.imageUrl.trim().length > 0) {
      rawImages = [v.imageUrl.trim()];
    }

    if (rawImages.length > 5) {
      throw new BadRequestException("A maximum of 5 images per variant is allowed");
    }

    const primaryImg = rawImages.length > 0 ? rawImages[0] : null;

    return {
      ...v,
      images: rawImages,
      imageUrl: primaryImg,
      isDefault: idx === defaultIdx,
    };
  });
}

async function prepareVariantsForSave(variants: any[] | undefined, uploadService: any): Promise<any[] | undefined> {
  if (!variants || variants.length === 0) return variants;
  const normalized = normalizeVariants(variants) || [];
  return Promise.all(
    normalized.map(async (v) => {
      const relocatedImages = await uploadService.relocateMultipleToNamespace(
        v.images || [],
        "products",
      );
      const primaryUrl = relocatedImages.length > 0 ? relocatedImages[0] : null;
      return {
        ...v,
        images: relocatedImages,
        imageUrl: primaryUrl,
      };
    }),
  );
}

function resolveVariantName(name?: string, attributes?: Record<string, any>): string {
  if (name && name.trim().length > 0) {
    return name.trim();
  }
  if (attributes && typeof attributes === 'object') {
    const vals = Object.values(attributes)
      .filter((val) => val !== undefined && val !== null && String(val).trim().length > 0)
      .map((val) => String(val).trim());
    if (vals.length > 0) {
      return vals.join(' / ');
    }
  }
  return 'Default Variant';
}

function validateVariantAttributes(variants: { attributes?: Record<string, any> }[]) {
  const seenKeys = new Set<string>();
  for (const v of variants) {
    const key = getCanonicalAttributeKey(v.attributes);
    if (key && seenKeys.has(key)) {
      throw new BadRequestException(
        "Duplicate variant combination found: " + JSON.stringify(v.attributes),
      );
    }
    if (key) {
      seenKeys.add(key);
    }
  }
}

function computeShippingDerived(item: {
  shippingWeightKg?: number | null;
  shippingLengthCm?: number | null;
  shippingBreadthCm?: number | null;
  shippingHeightCm?: number | null;
}): {
  shippingWidthCm: number | null;
  volumetricWeightKg: number | null;
  chargeableWeightKg: number | null;
} {
  const w = item.shippingWeightKg;
  const l = item.shippingLengthCm;
  const b = item.shippingBreadthCm;
  const h = item.shippingHeightCm;

  const shippingWidthCm = b ?? null;

  if (l && b && h && l > 0 && b > 0 && h > 0) {
    const volumetricWeightKg = Math.round(((l * b * h) / 5000) * 1000) / 1000;
    const deadWeight = w && w > 0 ? w : 0;
    const chargeableWeightKg = Math.max(deadWeight, volumetricWeightKg);
    return {
      shippingWidthCm,
      volumetricWeightKg,
      chargeableWeightKg: Math.round(chargeableWeightKg * 1000) / 1000,
    };
  }

  return { shippingWidthCm, volumetricWeightKg: null, chargeableWeightKg: null };
}

function enrichProductWithShipping(product: any): any {
  if (!product) return product;

  const derived = computeShippingDerived(product);
  const enriched = { ...product, ...derived };

  if (Array.isArray(enriched.variants)) {
    enriched.variants = enriched.variants.map((v: any) => ({
      ...v,
      ...computeShippingDerived(v),
    }));
  }

  return enriched;
}

@Injectable()
export class ProductsService {
  private async validateVariantImagesOwnership(
    variants: any[] | undefined,
    currentProductId: string | undefined,
  ) {
    if (!variants || variants.length === 0) return;
    const allVariantImages: string[] = [];
    for (const v of variants) {
      if (Array.isArray(v.images)) {
        for (const img of v.images) {
          if (typeof img === "string" && img.trim()) {
            allVariantImages.push(img.trim());
          }
        }
      }
      if (v.imageUrl && typeof v.imageUrl === "string" && v.imageUrl.trim()) {
        allVariantImages.push(v.imageUrl.trim());
      }
    }

    if (allVariantImages.length === 0) return;

    const [otherMedia, otherVariants, otherProducts] = await Promise.all([
      this.prisma.productMedia.findFirst({
        where: {
          url: { in: allVariantImages },
          ...(currentProductId ? { productId: { not: currentProductId } } : {}),
        },
        select: { url: true, productId: true },
      }),
      this.prisma.productVariant.findFirst({
        where: {
          OR: [
            { imageUrl: { in: allVariantImages } },
            { images: { hasSome: allVariantImages } },
          ],
          ...(currentProductId ? { productId: { not: currentProductId } } : {}),
        },
        select: { imageUrl: true, images: true, productId: true },
      }),
      this.prisma.product.findFirst({
        where: {
          OR: [
            { imageUrl: { in: allVariantImages } },
            { images: { hasSome: allVariantImages } },
          ],
          ...(currentProductId ? { id: { not: currentProductId } } : {}),
        },
        select: { imageUrl: true, images: true, id: true },
      }),
    ]);

    if (otherMedia || otherVariants || otherProducts) {
      throw new BadRequestException(
        "One or more variant images belong to another product and cannot be referenced",
      );
    }
  }

  private readonly logger = new Logger(ProductsService.name);

  @Optional()
  @Inject(SiteRefreshService)
  private readonly siteRefresh?: SiteRefreshService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly uploadService: UploadService,
    private readonly stockAlertService: StockAlertService,
    private readonly redis: RedisService,
  ) {}

  /** `before` is the product as it was, in case its slug or category has changed */
  private async invalidateProductCache(
    productId?: string,
    slug?: string,
    before?: ChangedProduct,
  ) {
    if (productId) {
      this.siteRefresh?.productsChanged([before ?? { id: productId, slug }]);
    }
    const keys: string[] = [];
    if (productId) keys.push(CacheKeys.productDetails(productId));
    if (slug) keys.push(CacheKeys.productDetails(slug));
    if (keys.length) await this.redis.del(keys);
    await this.redis.delByPattern('cache:catalog:home:feed*');
  }

  /**
   * Helper to generate a URL-safe kebab-case slug
   */
  private generateSlug(text: string): string {
    return text
      .toLowerCase()
      .trim()
      .replace(/[^\w\s-]/g, '')
      .replace(/[\s_-]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  /**
   * Helper to ensure unique slug for product
   */
  private async ensureUniqueSlug(
    baseSlug: string,
    excludeProductId?: string,
  ): Promise<string> {
    let slug = this.generateSlug(baseSlug);
    let counter = 1;

    while (true) {
      const existing = await this.prisma.product.findUnique({
        where: { slug },
        select: { id: true },
      });

      if (!existing || (excludeProductId && existing.id === excludeProductId)) {
        return slug;
      }

      slug = `${this.generateSlug(baseSlug)}-${counter}`;
      counter++;
    }
  }

  /**
   * GET /api/v1/admin/products
   * List all products with advanced search, filters, sorting, pagination, and inventory summary
   */
  async getProducts(query: AdminProductsQueryDto = {}) {
    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;
    const threshold = query.lowStockThreshold || 10;

    const where: any = {
      deletedAt: null,
    };

    if (query.search && query.search.trim()) {
      const s = query.search.trim();
      where.OR = [
        { name: { contains: s, mode: 'insensitive' } },
        { brand: { contains: s, mode: 'insensitive' } },
        { slug: { contains: s, mode: 'insensitive' } },
        { descriptionTitle: { contains: s, mode: 'insensitive' } },
        { description: { contains: s, mode: 'insensitive' } },
        { materials: { contains: s, mode: 'insensitive' } },
        { sku: { contains: s, mode: 'insensitive' } },
        {
          variants: {
            some: {
              OR: [
                { name: { contains: s, mode: 'insensitive' } },
                { sku: { contains: s, mode: 'insensitive' } },
              ],
            },
          },
        },
      ];
    }

    if (query.status) {
      where.status = query.status;
    }

    if (query.categoryId) {
      where.categoryId = query.categoryId;
    }

    if (query.petSpecies) {
      where.petSpecies = query.petSpecies;
    }

    if (query.dietaryPreference) {
      where.dietaryPreference = query.dietaryPreference;
    }

    if (query.brand) {
      where.brand = { contains: query.brand.trim(), mode: 'insensitive' };
    }

    if (query.minPrice !== undefined || query.maxPrice !== undefined) {
      where.price = {
        ...(query.minPrice !== undefined && { gte: query.minPrice }),
        ...(query.maxPrice !== undefined && { lte: query.maxPrice }),
      };
    }

    if (query.inStock !== undefined) {
      where.stock = query.inStock ? { gt: 0 } : 0;
    }

    if (query.isLowStock) {
      where.stock = { gt: 0, lte: threshold };
    }

    if (query.isTrending !== undefined) {
      where.isTrending = query.isTrending;
    }

    if (query.isBestSeller !== undefined) {
      where.isBestSeller = query.isBestSeller;
    }

    let orderBy: any = { createdAt: 'desc' };
    switch (query.sort) {
      case AdminProductSortEnum.CREATED_AT_ASC:
        orderBy = { createdAt: 'asc' };
        break;
      case AdminProductSortEnum.PRICE_ASC:
        orderBy = { price: 'asc' };
        break;
      case AdminProductSortEnum.PRICE_DESC:
        orderBy = { price: 'desc' };
        break;
      case AdminProductSortEnum.NAME_ASC:
        orderBy = { name: 'asc' };
        break;
      case AdminProductSortEnum.NAME_DESC:
        orderBy = { name: 'desc' };
        break;
      case AdminProductSortEnum.STOCK_ASC:
        orderBy = { stock: 'asc' };
        break;
      case AdminProductSortEnum.STOCK_DESC:
        orderBy = { stock: 'desc' };
        break;
      case AdminProductSortEnum.RATING_DESC:
        orderBy = { rating: 'desc' };
        break;
      case AdminProductSortEnum.CREATED_AT_DESC:
      default:
        orderBy = { createdAt: 'desc' };
        break;
    }

    const [
      products,
      total,
      activeCount,
      draftCount,
      inactiveCount,
      lowStockCount,
      outOfStockCount,
    ] = await Promise.all([
      this.prisma.product.findMany({
        where,
        orderBy,
        skip,
        take: limit,
        include: {
          category: {
            select: { id: true, name: true, slug: true },
          },
          variants: {
            select: {
              id: true,
              name: true,
              sku: true,
              price: true,
              discountPrice: true,
              vipPrice: true,
              stock: true,
              attributes: true,
              imageUrl: true,
              shippingWeightKg: true,
              shippingLengthCm: true,
              shippingBreadthCm: true,
              shippingHeightCm: true,
            },
          },
          media: {
            orderBy: { order: 'asc' },
          },
          _count: {
            select: {
              reviews: true,
              variants: true,
            },
          },
        },
      }),
      this.prisma.product.count({ where }),
      this.prisma.product.count({
        where: { deletedAt: null, status: ProductStatusEnum.ACTIVE },
      }),
      this.prisma.product.count({
        where: { deletedAt: null, status: ProductStatusEnum.DRAFT },
      }),
      this.prisma.product.count({
        where: { deletedAt: null, status: ProductStatusEnum.INACTIVE },
      }),
      this.prisma.product.count({
        where: { deletedAt: null, stock: { gt: 0, lte: threshold } },
      }),
      this.prisma.product.count({ where: { deletedAt: null, stock: 0 } }),
    ]);

    const totalPages = Math.ceil(total / limit);

    return {
      success: true,
      data: {
        products: products.map(enrichProductWithShipping),
        pagination: {
          total,
          page,
          limit,
          totalPages,
          hasNextPage: page < totalPages,
          hasPrevPage: page > 1,
        },
        summary: {
          totalProducts: total,
          activeCount,
          draftCount,
          inactiveCount,
          lowStockCount,
          outOfStockCount,
        },
      },
    };
  }

  /**
   * GET /api/v1/admin/products/:id
   * Get complete product details by ID or Slug
   */
  async getProductById(idOrSlug: string) {
    const isUuid = UUID_V4_REGEX.test(idOrSlug);

    const product = await this.prisma.product.findFirst({
      where: {
        ...(isUuid ? { id: idOrSlug } : { slug: idOrSlug }),
        deletedAt: null,
      },
      include: {
        category: true,
        variants: {
          orderBy: { createdAt: 'asc' },
        },
        media: {
          orderBy: { order: 'asc' },
        },
        reviews: {
          take: 5,
          orderBy: { createdAt: 'desc' },
        },
        _count: {
          select: {
            reviews: true,
            variants: true,
            wishlistItems: true,
            cartItems: true,
          },
        },
      },
    });

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    return {
      success: true,
      data: enrichProductWithShipping(product),
    };
  }

  /**
   * POST /api/v1/admin/products
   * Create a new product with variants and media
   */
  async createProduct(dto: CreateProductDto) {
    // 1. Verify category exists
    const category = await this.prisma.category.findUnique({
      where: { id: dto.categoryId },
    });
    if (!category) {
      throw new BadRequestException('Invalid categoryId: Category not found');
    }

    if (
      dto.discountPrice !== undefined &&
      dto.discountPrice !== null &&
      dto.discountPrice > dto.price
    ) {
      throw new BadRequestException(
        'Discount price (selling price) cannot exceed regular price (MRP)',
      );
    }

    const effectiveSellingForVip =
      dto.discountPrice !== undefined &&
      dto.discountPrice !== null &&
      dto.discountPrice > 0
        ? dto.discountPrice
        : dto.price;
    if (dto.vipPrice !== undefined && dto.vipPrice !== null) {
      if (dto.vipPrice < 0) {
        throw new BadRequestException('VIP price cannot be negative');
      }
      if (dto.vipPrice > effectiveSellingForVip) {
        throw new BadRequestException(
          'VIP price cannot exceed selling price',
        );
      }
    }

    // 2. Canonical image normalization & products namespace relocation
    const rawImages =
      dto.images && dto.images.length > 0
        ? dto.images
        : dto.imageUrl
          ? [dto.imageUrl]
          : [];
    const images = await this.uploadService.relocateMultipleToNamespace(
      rawImages,
      'products',
    );
    let primaryImageUrl = dto.imageUrl
      ? (await this.uploadService.relocateToNamespace(
          dto.imageUrl,
          'products',
        )) || dto.imageUrl
      : images[0] || '';
    if (!primaryImageUrl && images.length > 0) {
      primaryImageUrl = images[0];
    }

    if (images.length > 5) {
      throw new BadRequestException('A maximum of 5 product images is allowed');
    }

    const isVariantProduct = dto.variants && dto.variants.length > 0;
    if (dto.type === ProductType.SIMPLE && isVariantProduct) {
      throw new BadRequestException("SIMPLE products cannot have variants");
    }
    if (dto.type === ProductType.VARIABLE && !isVariantProduct) {
      throw new BadRequestException("VARIABLE products must have at least one variant");
    }
    const finalType = dto.type
      ? dto.type
      : isVariantProduct
        ? ProductType.VARIABLE
        : ProductType.SIMPLE;

    // Shipping & Package Dimensions Validation
    if (finalType === ProductType.SIMPLE) {
      if (
        dto.shippingWeightKg === undefined ||
        dto.shippingWeightKg === null ||
        typeof dto.shippingWeightKg !== "number" ||
        isNaN(dto.shippingWeightKg) ||
        dto.shippingWeightKg <= 0
      ) {
        throw new BadRequestException(
          "Shipping weight is required and must be greater than 0 for simple products",
        );
      }
      if (
        dto.shippingLengthCm === undefined ||
        dto.shippingLengthCm === null ||
        typeof dto.shippingLengthCm !== "number" ||
        isNaN(dto.shippingLengthCm) ||
        dto.shippingLengthCm <= 0
      ) {
        throw new BadRequestException(
          "Package length is required and must be greater than 0 for simple products",
        );
      }
      if (
        dto.shippingBreadthCm === undefined ||
        dto.shippingBreadthCm === null ||
        typeof dto.shippingBreadthCm !== "number" ||
        isNaN(dto.shippingBreadthCm) ||
        dto.shippingBreadthCm <= 0
      ) {
        throw new BadRequestException(
          "Package breadth is required and must be greater than 0 for simple products",
        );
      }
      if (
        dto.shippingHeightCm === undefined ||
        dto.shippingHeightCm === null ||
        typeof dto.shippingHeightCm !== "number" ||
        isNaN(dto.shippingHeightCm) ||
        dto.shippingHeightCm <= 0
      ) {
        throw new BadRequestException(
          "Package height is required and must be greater than 0 for simple products",
        );
      }
    } else if (finalType === ProductType.VARIABLE) {
      if (!dto.variants || dto.variants.length === 0) {
        throw new BadRequestException(
          "VARIABLE products must have at least one variant",
        );
      }
      for (const v of dto.variants) {
        const varName = v.name || "Unnamed variant";
        if (
          v.shippingWeightKg === undefined ||
          v.shippingWeightKg === null ||
          typeof v.shippingWeightKg !== "number" ||
          isNaN(v.shippingWeightKg) ||
          v.shippingWeightKg <= 0
        ) {
          throw new BadRequestException(
            `Shipping weight is required and must be greater than 0 for variant "${varName}"`,
          );
        }
        if (
          v.shippingLengthCm === undefined ||
          v.shippingLengthCm === null ||
          typeof v.shippingLengthCm !== "number" ||
          isNaN(v.shippingLengthCm) ||
          v.shippingLengthCm <= 0
        ) {
          throw new BadRequestException(
            `Package length is required and must be greater than 0 for variant "${varName}"`,
          );
        }
        if (
          v.shippingBreadthCm === undefined ||
          v.shippingBreadthCm === null ||
          typeof v.shippingBreadthCm !== "number" ||
          isNaN(v.shippingBreadthCm) ||
          v.shippingBreadthCm <= 0
        ) {
          throw new BadRequestException(
            `Package breadth is required and must be greater than 0 for variant "${varName}"`,
          );
        }
        if (
          v.shippingHeightCm === undefined ||
          v.shippingHeightCm === null ||
          typeof v.shippingHeightCm !== "number" ||
          isNaN(v.shippingHeightCm) ||
          v.shippingHeightCm <= 0
        ) {
          throw new BadRequestException(
            `Package height is required and must be greater than 0 for variant "${varName}"`,
          );
        }
      }
    }

    // Validate / resolve Product-level SKU
    let productSku: string | null = dto.sku && dto.sku.trim().length > 0 ? dto.sku.trim() : null;
    if (finalType === ProductType.SIMPLE && !productSku) {
      productSku = generateDefaultProductSku(dto.name);
    }

    if (productSku) {
      const existingProduct = await this.prisma.product.findFirst({
        where: { sku: { equals: productSku, mode: 'insensitive' } },
        select: { sku: true },
      });
      if (existingProduct) {
        throw new BadRequestException(
          `Product SKU "${existingProduct.sku}" already exists on another product`,
        );
      }

      const existingVariantWithSku = await this.prisma.productVariant.findFirst({
        where: { sku: { equals: productSku, mode: 'insensitive' } },
        select: { sku: true },
      });
      if (existingVariantWithSku) {
        throw new BadRequestException(
          `SKU "${productSku}" already exists on a product variant`,
        );
      }
    }

    if (dto.variants && dto.variants.length > 0) {
      await this.validateVariantImagesOwnership(dto.variants, undefined);
      validateVariantAttributes(dto.variants);
      const skus = dto.variants
        .map((v) => v.sku?.trim())
        .filter((s): s is string => !!s && s.length > 0);
      const lowerSkus = skus.map((s) => s.toLowerCase());
      const duplicate = lowerSkus.find((s, idx) => lowerSkus.indexOf(s) !== idx);
      if (duplicate) {
        throw new BadRequestException(
          `Duplicate variant SKU found: ${duplicate}`,
        );
      }
      if (skus.length > 0) {
        const existingVariant = await this.prisma.productVariant.findFirst({
          where: { sku: { in: skus, mode: "insensitive" } },
          select: { sku: true },
        });
        if (existingVariant) {
          throw new BadRequestException(
            `Variant SKU "${existingVariant.sku}" already exists on another product`,
          );
        }
      }

      for (const v of dto.variants) {
        if (v.price < 0) {
          throw new BadRequestException(
            `Variant "${v.name}" price cannot be negative`,
          );
        }
        if (v.discountPrice !== undefined && v.discountPrice !== null) {
          if (v.discountPrice < 0) {
            throw new BadRequestException(
              `Variant "${v.name}" discountPrice cannot be negative`,
            );
          }
          if (v.discountPrice >= v.price) {
            throw new BadRequestException(
              `Variant "${v.name}" discountPrice (${v.discountPrice}) must be less than regular price (${v.price})`,
            );
          }
        }
        if (v.vipPrice !== undefined && v.vipPrice !== null) {
          if (v.vipPrice < 0) {
            throw new BadRequestException(
              `Variant "${v.name}" vipPrice cannot be negative`,
            );
          }
          const vSelling =
            v.discountPrice !== undefined &&
            v.discountPrice !== null &&
            v.discountPrice > 0
              ? v.discountPrice
              : v.price;
          if (v.vipPrice > vSelling) {
            throw new BadRequestException(
              `Variant "${v.name}" vipPrice (${v.vipPrice}) cannot exceed selling price (${vSelling})`,
            );
          }
        }
      }
    }

    const effectiveStock = isVariantProduct
      ? dto.variants!.reduce((sum, v) => sum + (v.stock ?? 0), 0)
      : (dto.stock ?? 0);

    // 3. Generate unique slug
    const slug = await this.ensureUniqueSlug(dto.slug || dto.name);

        const preparedVariants = await prepareVariantsForSave(dto.variants, this.uploadService);

    // 4. Create product in transaction
    const createdProduct = await this.saveAllOrNothing(async (tx) => {
      const product = await tx.product.create({
        data: {
          name: dto.name,
          slug,
          sku: productSku,
          descriptionTitle:
            dto.descriptionTitle && dto.descriptionTitle.trim().length > 0
              ? dto.descriptionTitle.trim()
              : null,
          description: dto.description || null,
          materials:
            dto.materials && dto.materials.trim().length > 0
              ? dto.materials.trim()
              : null,
          price: dto.price,
          discountPrice: dto.discountPrice || null,
          vipPrice: dto.vipPrice !== undefined && dto.vipPrice !== null && dto.vipPrice > 0 ? dto.vipPrice : null,
          stock: effectiveStock,
          brand: dto.brand || null,
          petSpecies: dto.petSpecies || null,
          dietaryPreference: dto.dietaryPreference || null,
          categoryId: dto.categoryId,
          imageUrl: primaryImageUrl,
          images: images,
          status: dto.status || ProductStatusEnum.ACTIVE,
          type: finalType,
          seoTitle: dto.seoTitle || null,
          seoDescription: dto.seoDescription || null,
          shippingWeightKg: dto.shippingWeightKg !== undefined && dto.shippingWeightKg !== null ? dto.shippingWeightKg : null,
          shippingLengthCm: dto.shippingLengthCm !== undefined && dto.shippingLengthCm !== null ? dto.shippingLengthCm : null,
          shippingBreadthCm: dto.shippingBreadthCm !== undefined && dto.shippingBreadthCm !== null ? dto.shippingBreadthCm : null,
          shippingHeightCm: dto.shippingHeightCm !== undefined && dto.shippingHeightCm !== null ? dto.shippingHeightCm : null,
          attributes: (dto.attributes as any) || null,
          highlights: (dto.highlights as any) || null,
          ingredients: (dto.ingredients as any) || null,
          feedingGuide: (dto.feedingGuide as any) || null,
          careInstructions: dto.careInstructions || [],
          sizeGuide: (dto.sizeGuide as any) || null,
          faqs: (dto.faqs as any) || null,
          isTrending: dto.isTrending ?? false,
          isBestSeller: dto.isBestSeller ?? false,
          isReturnable: dto.isReturnable ?? true,
          ...(preparedVariants && preparedVariants.length > 0
            ? {
                variants: {
                  create: preparedVariants.map((v) => ({
                    name: resolveVariantName(v.name, v.attributes),
                    sku: v.sku || null,
                    price: v.price,
                    discountPrice: v.discountPrice || null,
                    vipPrice: v.vipPrice !== undefined && v.vipPrice !== null && v.vipPrice > 0 ? v.vipPrice : null,
                    stock: v.stock ?? 0,
                    attributes: v.attributes || {},
                    shippingWeightKg: v.shippingWeightKg !== undefined && v.shippingWeightKg !== null ? v.shippingWeightKg : null,
                    shippingLengthCm: v.shippingLengthCm !== undefined && v.shippingLengthCm !== null ? v.shippingLengthCm : null,
                    shippingBreadthCm: v.shippingBreadthCm !== undefined && v.shippingBreadthCm !== null ? v.shippingBreadthCm : null,
                    shippingHeightCm: v.shippingHeightCm !== undefined && v.shippingHeightCm !== null ? v.shippingHeightCm : null,
                    imageUrl: v.imageUrl || (v.images && v.images[0]) || null,
                    images: v.images || [],
                    isDefault: v.isDefault ?? false,
                  })),
                },
              }
            : {}),
          ...(images.length > 0
            ? {
                media: {
                  create: images.map((url, index) => ({
                    type: 'IMAGE',
                    url,
                    thumbnailUrl: null,
                    order: index,
                  })),
                },
              }
            : dto.media && dto.media.length > 0
              ? {
                  media: {
                    create: dto.media.map((m, index) => ({
                      type: 'IMAGE',
                      url: m.url,
                      thumbnailUrl: m.thumbnailUrl || null,
                      order: m.order ?? index,
                    })),
                  },
                }
              : {}),
        },
        include: {
          category: true,
          variants: true,
          media: {
            orderBy: { order: 'asc' },
          },
        },
      });

      return product;
    });

    await this.invalidateProductCache(createdProduct.id, createdProduct.slug);

    return {
      success: true,
      message: 'Product created successfully',
      data: enrichProductWithShipping(createdProduct),
    };
  }

  /**
   * Runs a save as one unit: either every step is stored or none is.
   */
  private async saveAllOrNothing<T>(
    save: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.prisma.$transaction(save, SAVE_LIMITS);
    } catch (err: any) {
      // P2028: the time limit was reached, and the database undid every step
      if (err?.code === 'P2028') {
        this.logger.error(`Product save took too long: ${err.message}`);
        throw new ServiceUnavailableException(
          'Saving took too long, so nothing was saved. Please try again.',
        );
      }
      throw err;
    }
  }

  private async readVariantStocks(
    tx: Prisma.TransactionClient,
    variantIds: string[],
  ): Promise<Map<string, number>> {
    const variants = await tx.productVariant.findMany({
      where: { id: { in: variantIds } },
      select: { id: true, stock: true },
    });
    return new Map(variants.map((v) => [v.id, v.stock]));
  }

  /**
   * PATCH /api/v1/admin/products/:id
   * Update existing product with optional variants and media updates
   */
  async updateProduct(id: string, dto: UpdateProductDto) {
    const existing = await this.prisma.product.findFirst({
      where: { id, deletedAt: null },
      include: { variants: true, media: true },
    });

    if (!existing) {
      throw new NotFoundException('Product not found');
    }

    if (dto.categoryId) {
      const category = await this.prisma.category.findUnique({
        where: { id: dto.categoryId },
      });
      if (!category) {
        throw new BadRequestException('Invalid categoryId: Category not found');
      }
    }

    const effectivePrice = dto.price !== undefined ? dto.price : existing.price;
    const effectiveDiscountPrice =
      dto.discountPrice !== undefined
        ? dto.discountPrice
        : existing.discountPrice;
    if (
      effectiveDiscountPrice !== null &&
      effectiveDiscountPrice !== undefined &&
      effectiveDiscountPrice > effectivePrice
    ) {
      throw new BadRequestException(
        'Discount price (selling price) cannot exceed regular price (MRP)',
      );
    }

    const effectiveVipPrice =
      dto.vipPrice !== undefined ? dto.vipPrice : existing.vipPrice;
    const effectiveSellingForVip =
      effectiveDiscountPrice !== null &&
      effectiveDiscountPrice !== undefined &&
      effectiveDiscountPrice > 0
        ? effectiveDiscountPrice
        : effectivePrice;
    if (effectiveVipPrice !== null && effectiveVipPrice !== undefined) {
      if (effectiveVipPrice < 0) {
        throw new BadRequestException('VIP price cannot be negative');
      }
      if (effectiveVipPrice > effectiveSellingForVip) {
        throw new BadRequestException(
          'VIP price cannot exceed selling price',
        );
      }
    }

    if (dto.images && dto.images.length > 5) {
      throw new BadRequestException('A maximum of 5 product images is allowed');
    }

    const existingVariantsCount = existing.variants.length;
    const hasNewVariantsPayload = dto.variants !== undefined;
    const newVariantsCount = hasNewVariantsPayload
      ? (dto.variants?.length ?? 0)
      : existingVariantsCount;

    if (dto.type === ProductType.SIMPLE && (newVariantsCount > 0 || (dto.variants && dto.variants.length > 0))) {
      throw new BadRequestException("SIMPLE products cannot have variants");
    }

    if (dto.type === ProductType.VARIABLE && newVariantsCount === 0) {
      throw new BadRequestException("VARIABLE products must have at least one variant");
    }

    if (existing.type === ProductType.VARIABLE && (dto.type === ProductType.SIMPLE || (hasNewVariantsPayload && dto.variants?.length === 0))) {
      const cartItemsCount = await this.prisma.cartItem.count({
        where: { productId: id },
      });
      if (cartItemsCount > 0) {
        throw new BadRequestException(
          "Cannot convert VARIABLE product to SIMPLE product: product has active cart references",
        );
      }
      if (existingVariantsCount > 0 && (!dto.variants || dto.variants.length === 0)) {
        throw new BadRequestException(
          "Cannot convert VARIABLE product to SIMPLE product: active variants exist and cannot be automatically destroyed",
        );
      }
    }

    const finalType = dto.type
      ? dto.type
      : hasNewVariantsPayload
        ? (dto.variants!.length > 0 ? ProductType.VARIABLE : ProductType.SIMPLE)
        : existing.type;

    // Shipping & Package Dimensions Validation for update
    if (finalType === ProductType.SIMPLE) {
      if (dto.shippingWeightKg !== undefined && (typeof dto.shippingWeightKg !== "number" || isNaN(dto.shippingWeightKg) || dto.shippingWeightKg <= 0)) {
        throw new BadRequestException("Shipping weight must be greater than 0");
      }
      if (dto.shippingLengthCm !== undefined && (typeof dto.shippingLengthCm !== "number" || isNaN(dto.shippingLengthCm) || dto.shippingLengthCm <= 0)) {
        throw new BadRequestException("Package length must be greater than 0");
      }
      if (dto.shippingBreadthCm !== undefined && (typeof dto.shippingBreadthCm !== "number" || isNaN(dto.shippingBreadthCm) || dto.shippingBreadthCm <= 0)) {
        throw new BadRequestException("Package breadth must be greater than 0");
      }
      if (dto.shippingHeightCm !== undefined && (typeof dto.shippingHeightCm !== "number" || isNaN(dto.shippingHeightCm) || dto.shippingHeightCm <= 0)) {
        throw new BadRequestException("Package height must be greater than 0");
      }
    } else if (finalType === ProductType.VARIABLE && dto.variants && dto.variants.length > 0) {
      for (const v of dto.variants) {
        const varName = v.name || "Unnamed variant";
        if (
          v.shippingWeightKg !== undefined &&
          (typeof v.shippingWeightKg !== "number" || isNaN(v.shippingWeightKg) || v.shippingWeightKg <= 0)
        ) {
          throw new BadRequestException(
            `Shipping weight must be greater than 0 for variant "${varName}"`,
          );
        }
        if (
          v.shippingLengthCm !== undefined &&
          (typeof v.shippingLengthCm !== "number" || isNaN(v.shippingLengthCm) || v.shippingLengthCm <= 0)
        ) {
          throw new BadRequestException(
            `Package length must be greater than 0 for variant "${varName}"`,
          );
        }
        if (
          v.shippingBreadthCm !== undefined &&
          (typeof v.shippingBreadthCm !== "number" || isNaN(v.shippingBreadthCm) || v.shippingBreadthCm <= 0)
        ) {
          throw new BadRequestException(
            `Package breadth must be greater than 0 for variant "${varName}"`,
          );
        }
        if (
          v.shippingHeightCm !== undefined &&
          (typeof v.shippingHeightCm !== "number" || isNaN(v.shippingHeightCm) || v.shippingHeightCm <= 0)
        ) {
          throw new BadRequestException(
            `Package height must be greater than 0 for variant "${varName}"`,
          );
        }
      }
    }

    let updatedProductSku: string | null | undefined = undefined;
    if (dto.sku !== undefined) {
      const cleanSku = dto.sku && dto.sku.trim().length > 0 ? dto.sku.trim() : null;
      if (cleanSku) {
        const existingProduct = await this.prisma.product.findFirst({
          where: { sku: { equals: cleanSku, mode: 'insensitive' }, id: { not: id } },
          select: { sku: true },
        });
        if (existingProduct) {
          throw new BadRequestException(
            `Product SKU "${existingProduct.sku}" already exists on another product`,
          );
        }

        const existingVariant = await this.prisma.productVariant.findFirst({
          where: { sku: { equals: cleanSku, mode: 'insensitive' }, productId: { not: id } },
          select: { sku: true },
        });
        if (existingVariant) {
          throw new BadRequestException(
            `SKU "${cleanSku}" already exists on a product variant`,
          );
        }
      }
      updatedProductSku = cleanSku;
    }

    if (dto.variants && dto.variants.length > 0) {
      await this.validateVariantImagesOwnership(dto.variants, id);
      validateVariantAttributes(dto.variants);
      const skus = dto.variants
        .map((v) => v.sku?.trim())
        .filter((s): s is string => !!s && s.length > 0);
      const lowerSkus = skus.map((s) => s.toLowerCase());
      const duplicate = lowerSkus.find((s, idx) => lowerSkus.indexOf(s) !== idx);
      if (duplicate) {
        throw new BadRequestException(
          `Duplicate variant SKU found: ${duplicate}`,
        );
      }
      if (skus.length > 0) {
        const existingVariant = await this.prisma.productVariant.findFirst({
          where: { sku: { in: skus, mode: "insensitive" }, productId: { not: id } },
          select: { sku: true },
        });
        if (existingVariant) {
          throw new BadRequestException(
            `Variant SKU "${existingVariant.sku}" already exists on another product`,
          );
        }
      }

      for (const v of dto.variants) {
        if (v.price < 0) {
          throw new BadRequestException(
            `Variant "${v.name}" price cannot be negative`,
          );
        }
        if (v.discountPrice !== undefined && v.discountPrice !== null) {
          if (v.discountPrice < 0) {
            throw new BadRequestException(
              `Variant "${v.name}" discountPrice cannot be negative`,
            );
          }
          if (v.discountPrice >= v.price) {
            throw new BadRequestException(
              `Variant "${v.name}" discountPrice (${v.discountPrice}) must be less than regular price (${v.price})`,
            );
          }
        }
        if (v.vipPrice !== undefined && v.vipPrice !== null) {
          if (v.vipPrice < 0) {
            throw new BadRequestException(
              `Variant "${v.name}" vipPrice cannot be negative`,
            );
          }
          const vSelling =
            v.discountPrice !== undefined &&
            v.discountPrice !== null &&
            v.discountPrice > 0
              ? v.discountPrice
              : v.price;
          if (v.vipPrice > vSelling) {
            throw new BadRequestException(
              `Variant "${v.name}" vipPrice (${v.vipPrice}) cannot exceed selling price (${vSelling})`,
            );
          }
        }
      }
    }

    const effectiveStock = (dto.variants && dto.variants.length > 0) ? dto.variants.reduce((sum, v) => sum + (v.stock ?? 0), 0) : (dto.stock !== undefined ? dto.stock : existing.stock);
    const preparedVariants = await prepareVariantsForSave(dto.variants, this.uploadService);

    let slug = existing.slug;
    if (dto.slug || (dto.name && dto.name !== existing.name && !dto.slug)) {
      slug = await this.ensureUniqueSlug(dto.slug || dto.name!, id);
    }

    // Relocate product images and variant images to 'products' namespace
    const relocatedImages =
      dto.images !== undefined
        ? await this.uploadService.relocateMultipleToNamespace(
            dto.images,
            'products',
          )
        : undefined;
    let relocatedImageUrl: string | undefined = undefined;
    if (dto.imageUrl) {
      relocatedImageUrl =
        (await this.uploadService.relocateToNamespace(
          dto.imageUrl,
          'products',
        )) || dto.imageUrl;
    }

        // Gallery diff cleanup calculation
    let imagesToDelete: string[] = [];
    if (relocatedImages !== undefined) {
      const existingImages = existing.images || [];
      const newImagesSet = new Set(relocatedImages);
      const removedImages = existingImages.filter(
        (oldImg) => !newImagesSet.has(oldImg),
      );

      // Do NOT delete image if still referenced by any remaining variant
      const remainingVariantImages = new Set<string>();
      const variantsToCheck = preparedVariants || existing.variants;
      if (variantsToCheck) {
        for (const v of variantsToCheck) {
          if (v.imageUrl) remainingVariantImages.add(v.imageUrl);
          if (Array.isArray(v.images)) {
            for (const img of v.images) {
              if (img) remainingVariantImages.add(img);
            }
          }
        }
      }

      imagesToDelete = removedImages.filter(
        (img) => !remainingVariantImages.has(img),
      );
    }

    const stockEvents: Array<{ productId: string; variantId?: string | null; previousStock: number; newStock: number }> = [];

    const updatedProduct = await this.saveAllOrNothing(async (tx) => {
      // 1. Update main product fields
      await tx.product.update({
        where: { id },
        data: {
          ...(dto.name !== undefined && { name: dto.name }),
          ...(slug !== existing.slug && { slug }),
          ...(updatedProductSku !== undefined && { sku: updatedProductSku }),
          ...(dto.descriptionTitle !== undefined && {
            descriptionTitle:
              dto.descriptionTitle && dto.descriptionTitle.trim().length > 0
                ? dto.descriptionTitle.trim()
                : null,
          }),
          ...(dto.description !== undefined && {
            description: dto.description,
          }),
          ...(dto.materials !== undefined && {
            materials:
              dto.materials && dto.materials.trim().length > 0
                ? dto.materials.trim()
                : null,
          }),
          ...(dto.price !== undefined && { price: dto.price }),
          ...(dto.discountPrice !== undefined && {
            discountPrice: dto.discountPrice,
          }),
          ...(dto.vipPrice !== undefined && {
            vipPrice: dto.vipPrice !== null && dto.vipPrice > 0 ? dto.vipPrice : null,
          }),
          ...(dto.stock !== undefined && { stock: dto.stock }),
          ...(dto.brand !== undefined && { brand: dto.brand }),
          ...(dto.petSpecies !== undefined && { petSpecies: dto.petSpecies }),
          ...(dto.dietaryPreference !== undefined && {
            dietaryPreference: dto.dietaryPreference,
          }),
          ...(dto.categoryId !== undefined && { categoryId: dto.categoryId }),
          ...(relocatedImageUrl !== undefined && {
            imageUrl: relocatedImageUrl,
          }),
          ...(relocatedImages !== undefined && {
            images: relocatedImages,
            ...(!relocatedImageUrl &&
              !dto.imageUrl &&
              relocatedImages.length > 0 && { imageUrl: relocatedImages[0] }),
          }),
          ...(dto.status !== undefined && { status: dto.status }),
          ...(dto.seoTitle !== undefined && { seoTitle: dto.seoTitle }),
          ...(dto.seoDescription !== undefined && {
            seoDescription: dto.seoDescription,
          }),
          ...(dto.shippingWeightKg !== undefined && {
            shippingWeightKg: dto.shippingWeightKg,
          }),
          ...(dto.shippingLengthCm !== undefined && {
            shippingLengthCm: dto.shippingLengthCm,
          }),
          ...(dto.shippingBreadthCm !== undefined && {
            shippingBreadthCm: dto.shippingBreadthCm,
          }),
          ...(dto.shippingHeightCm !== undefined && {
            shippingHeightCm: dto.shippingHeightCm,
          }),
          ...(dto.attributes !== undefined && {
            attributes: dto.attributes as any,
          }),
          ...(dto.highlights !== undefined && {
            highlights: dto.highlights as any,
          }),
          ...(dto.ingredients !== undefined && {
            ingredients: dto.ingredients as any,
          }),
          ...(dto.feedingGuide !== undefined && {
            feedingGuide: dto.feedingGuide as any,
          }),
          ...(dto.careInstructions !== undefined && {
            careInstructions: dto.careInstructions,
          }),
          ...(dto.sizeGuide !== undefined && {
            sizeGuide: dto.sizeGuide as any,
          }),
          ...(dto.faqs !== undefined && {
            faqs: dto.faqs as any,
          }),
          ...(dto.isTrending !== undefined && { isTrending: dto.isTrending }),
          ...(dto.isBestSeller !== undefined && {
            isBestSeller: dto.isBestSeller,
          }),
          ...(dto.isReturnable !== undefined && {
            isReturnable: dto.isReturnable,
          }),
        },
      });

      // Synchronize media: images[] is canonical
      if (relocatedImages !== undefined) {
        await tx.productMedia.deleteMany({
          where: { productId: id },
        });
        await tx.productMedia.createMany({
          data: relocatedImages.map((url, i) => ({
            productId: id,
            type: 'IMAGE',
            url,
            thumbnailUrl: null,
            order: i,
          })),
        });
      } else if (dto.media) {
        const providedMediaIds = dto.media
          .map((m) => m.id)
          .filter((mid): mid is string => !!mid);

        await tx.productMedia.deleteMany({
          where: {
            productId: id,
            id: { notIn: providedMediaIds },
          },
        });

        for (let i = 0; i < dto.media.length; i++) {
          const m = dto.media[i];
          if (m.id) {
            await tx.productMedia.update({
              where: { id: m.id },
              data: {
                type: 'IMAGE',
                url: m.url,
                thumbnailUrl: m.thumbnailUrl || null,
                order: m.order ?? i,
              },
            });
          }
        }
        await tx.productMedia.createMany({
          data: dto.media.flatMap((m, i) =>
            m.id
              ? []
              : [
                  {
                    productId: id,
                    type: 'IMAGE',
                    url: m.url,
                    thumbnailUrl: m.thumbnailUrl || null,
                    order: m.order ?? i,
                  },
                ],
          ),
        });
      }

      // 2. Update variants if provided
      if (preparedVariants) {
        const providedVariantIds = preparedVariants
          .map((v) => v.id)
          .filter((vid): vid is string => !!vid);

        // Delete variants that were removed
        await tx.productVariant.deleteMany({
          where: {
            productId: id,
            id: { notIn: providedVariantIds },
          },
        });

        // Upsert variants
        const previousStocks = await this.readVariantStocks(tx, providedVariantIds);
        for (const v of preparedVariants) {
          if (v.id) {
            const pStock = previousStocks.get(v.id) ?? 0;
            const newVStock = v.stock ?? 0;
            await tx.productVariant.update({
              where: { id: v.id },
              data: {
                name: resolveVariantName(v.name, v.attributes),
                sku: v.sku || null,
                price: v.price,
                discountPrice: v.discountPrice || null,
                vipPrice: v.vipPrice !== undefined && v.vipPrice !== null && v.vipPrice > 0 ? v.vipPrice : null,
                stock: newVStock,
                attributes: v.attributes || {},
                ...(v.shippingWeightKg !== undefined && {
                  shippingWeightKg: v.shippingWeightKg,
                }),
                ...(v.shippingLengthCm !== undefined && {
                  shippingLengthCm: v.shippingLengthCm,
                }),
                ...(v.shippingBreadthCm !== undefined && {
                  shippingBreadthCm: v.shippingBreadthCm,
                }),
                ...(v.shippingHeightCm !== undefined && {
                  shippingHeightCm: v.shippingHeightCm,
                }),
                imageUrl: v.imageUrl || null,
                images: v.images || [],
                isDefault: v.isDefault ?? false,
              },
            });
            if (pStock !== newVStock) {
              stockEvents.push({ productId: id, variantId: v.id, previousStock: pStock, newStock: newVStock });
            }
          } else {
            await tx.productVariant.create({
              data: {
                productId: id,
                name: resolveVariantName(v.name, v.attributes),
                sku: v.sku || null,
                price: v.price,
                discountPrice: v.discountPrice || null,
                vipPrice: v.vipPrice !== undefined && v.vipPrice !== null && v.vipPrice > 0 ? v.vipPrice : null,
                stock: v.stock ?? 0,
                attributes: v.attributes || {},
                shippingWeightKg: v.shippingWeightKg !== undefined && v.shippingWeightKg !== null ? v.shippingWeightKg : null,
                shippingLengthCm: v.shippingLengthCm !== undefined && v.shippingLengthCm !== null ? v.shippingLengthCm : null,
                shippingBreadthCm: v.shippingBreadthCm !== undefined && v.shippingBreadthCm !== null ? v.shippingBreadthCm : null,
                shippingHeightCm: v.shippingHeightCm !== undefined && v.shippingHeightCm !== null ? v.shippingHeightCm : null,
                imageUrl: v.imageUrl || null,
                images: v.images || [],
                isDefault: v.isDefault ?? false,
              },
            });
          }
        }

        // Recalculate derived product stock from variants
        const activeVariants = await tx.productVariant.findMany({
          where: { productId: id },
          select: { stock: true },
        });
        if (activeVariants.length > 0) {
          const totalVariantStock = activeVariants.reduce(
            (sum, v) => sum + v.stock,
            0,
          );
          await tx.product.update({
            where: { id },
            data: { stock: totalVariantStock },
          });
        }
      }

      // 3. Update media if provided
      if (dto.media) {
        const providedMediaIds = dto.media
          .map((m) => m.id)
          .filter((mid): mid is string => !!mid);

        // Delete removed media
        await tx.productMedia.deleteMany({
          where: {
            productId: id,
            id: { notIn: providedMediaIds },
          },
        });

        // Upsert media items
        for (let i = 0; i < dto.media.length; i++) {
          const m = dto.media[i];
          if (m.id) {
            await tx.productMedia.update({
              where: { id: m.id },
              data: {
                type: m.type || 'IMAGE',
                url: m.url,
                thumbnailUrl: m.thumbnailUrl || null,
                order: m.order ?? i,
              },
            });
          }
        }
        await tx.productMedia.createMany({
          data: dto.media.flatMap((m, i) =>
            m.id
              ? []
              : [
                  {
                    productId: id,
                    type: m.type || 'IMAGE',
                    url: m.url,
                    thumbnailUrl: m.thumbnailUrl || null,
                    order: m.order ?? i,
                  },
                ],
          ),
        });
      }

      return tx.product.findUnique({
        where: { id },
        include: {
          category: true,
          variants: { orderBy: { createdAt: 'asc' } },
          media: { orderBy: { order: 'asc' } },
        },
      });
    });

    // Physically delete removed images that are not shared by remaining variants
    if (imagesToDelete.length > 0) {
      try {
        await this.uploadService.deleteFilesByUrls(imagesToDelete);
      } catch (err: any) {
        this.logger.warn(
          `Failed to cleanup removed product images for product "${id}": ${err?.message || err}`,
        );
      }
    }

    await this.invalidateProductCache(
      updatedProduct?.id,
      updatedProduct?.slug,
      existing,
    );

    return {
      success: true,
      message: 'Product updated successfully',
      data: enrichProductWithShipping(updatedProduct!),
    };
  }

  /**
   * DELETE /api/v1/admin/products/:id
   * Soft-delete product (or hard delete if permanent=true)
   */
  async deleteProduct(id: string, permanent: boolean = false) {
    const existing = await this.prisma.product.findUnique({
      where: { id },
      include: {
        variants: true,
        media: true,
      },
    });

    if (!existing || (!permanent && existing.deletedAt !== null)) {
      throw new NotFoundException('Product not found');
    }

    const imageUrls: string[] = [];
    if (existing.imageUrl) imageUrls.push(existing.imageUrl);
    if (Array.isArray(existing.images)) imageUrls.push(...existing.images);
    if (Array.isArray(existing.media)) {
      for (const m of existing.media) {
        if (m.url) imageUrls.push(m.url);
        if (m.thumbnailUrl) imageUrls.push(m.thumbnailUrl);
      }
    }
    if (Array.isArray(existing.variants)) {
      for (const v of existing.variants) {
        if (v.imageUrl) imageUrls.push(v.imageUrl);
        if (Array.isArray(v.images)) {
          for (const img of v.images) {
            if (img && typeof img === "string") imageUrls.push(img);
          }
        }
      }
    }

    if (permanent) {
      await this.prisma.product.delete({
        where: { id },
      });
    } else {
      await this.prisma.product.update({
        where: { id },
        data: { deletedAt: new Date() },
      });
    }

    if (imageUrls.length > 0) {
      await this.uploadService.deleteFilesByUrls(imageUrls);
    }

    await this.invalidateProductCache(id, existing.slug, existing);

    return {
      success: true,
      message: permanent
        ? 'Product permanently deleted'
        : 'Product soft-deleted successfully',
    };
  }

  /**
   * PATCH /api/v1/admin/products/:id/status
   * Update single product status
   */
  async updateProductStatus(id: string, dto: UpdateProductStatusDto) {
    const existing = await this.prisma.product.findFirst({
      where: { id, deletedAt: null },
    });

    if (!existing) {
      throw new NotFoundException('Product not found');
    }

    const updated = await this.prisma.product.update({
      where: { id },
      data: { status: dto.status },
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        updatedAt: true,
      },
    });

    await this.invalidateProductCache(id, updated.slug);

    return {
      success: true,
      message: `Product status updated to ${dto.status}`,
      data: updated,
    };
  }

  /**
   * PATCH /api/v1/admin/products/bulk-status
   * Update status for multiple products
   */
  async bulkUpdateStatus(dto: BulkProductStatusDto) {
    if (!dto.productIds || dto.productIds.length === 0) {
      throw new BadRequestException('productIds array cannot be empty');
    }

    const result = await this.prisma.product.updateMany({
      where: {
        id: { in: dto.productIds },
        deletedAt: null,
      },
      data: {
        status: dto.status,
      },
    });

    for (const id of dto.productIds) await this.invalidateProductCache(id);

    return {
      success: true,
      message: `Successfully updated status to ${dto.status} for ${result.count} products`,
      data: {
        updatedCount: result.count,
        status: dto.status,
        productIds: dto.productIds,
      },
    };
  }

  /**
   * POST /api/v1/admin/products/bulk-delete
   * Bulk soft-delete (or hard-delete) multiple products
   */
  async bulkDelete(dto: BulkProductDeleteDto) {
    if (!dto.productIds || dto.productIds.length === 0) {
      throw new BadRequestException('productIds array cannot be empty');
    }

    const productsToDelete = await this.prisma.product.findMany({
      where: { id: { in: dto.productIds } },
      include: {
        variants: true,
        media: true,
      },
    });

    const imageUrls: string[] = [];
    for (const prod of productsToDelete) {
      if (prod.imageUrl) imageUrls.push(prod.imageUrl);
      if (Array.isArray(prod.images)) imageUrls.push(...prod.images);
      if (Array.isArray(prod.media)) {
        for (const m of prod.media) {
          if (m.url) imageUrls.push(m.url);
          if (m.thumbnailUrl) imageUrls.push(m.thumbnailUrl);
        }
      }
      if (Array.isArray(prod.variants)) {
        for (const v of prod.variants) {
          if (v.imageUrl) imageUrls.push(v.imageUrl);
          if (Array.isArray(v.images)) {
            for (const img of v.images) {
              if (img && typeof img === "string") imageUrls.push(img);
            }
          }
        }
      }
    }

    let deletedCount = 0;
    if (dto.permanent) {
      const res = await this.prisma.product.deleteMany({
        where: { id: { in: dto.productIds } },
      });
      deletedCount = res.count;
    } else {
      const res = await this.prisma.product.updateMany({
        where: { id: { in: dto.productIds }, deletedAt: null },
        data: { deletedAt: new Date() },
      });
      deletedCount = res.count;
    }

    if (imageUrls.length > 0) {
      await this.uploadService.deleteFilesByUrls(imageUrls);
    }

    for (const prod of productsToDelete) {
      await this.invalidateProductCache(prod.id, prod.slug, prod);
    }

    return {
      success: true,
      message: `Successfully deleted ${deletedCount} products`,
      data: {
        deletedCount,
        permanent: dto.permanent ?? false,
      },
    };
  }

  /**
   * PATCH /api/v1/admin/products/:id/stock
   * Update main stock and/or variant stocks
   */
    async updateStock(id: string, dto: UpdateProductStockDto) {
    const existing = await this.prisma.product.findFirst({
      where: { id, deletedAt: null },
      include: { variants: true },
    });

    if (!existing) {
      throw new NotFoundException("Product not found");
    }

    const stockEvents: Array<{ productId: string; variantId?: string | null; previousStock: number; newStock: number }> = [];

    await this.saveAllOrNothing(async (tx) => {
      if (dto.variantStocks && dto.variantStocks.length > 0) {
        const previousStocks = await this.readVariantStocks(
          tx,
          dto.variantStocks.map((vs) => vs.variantId),
        );
        for (const vs of dto.variantStocks) {
          const pStock = previousStocks.get(vs.variantId) ?? 0;
          await tx.productVariant.update({
            where: { id: vs.variantId },
            data: { stock: vs.stock },
          });
          if (pStock !== vs.stock) {
            stockEvents.push({ productId: id, variantId: vs.variantId, previousStock: pStock, newStock: vs.stock });
          }
        }
      } else if (dto.stock !== undefined) {
        const curP = await tx.product.findUnique({ where: { id }, select: { stock: true } });
        const pStock = curP ? curP.stock : 0;
        if (pStock !== dto.stock) {
          stockEvents.push({ productId: id, previousStock: pStock, newStock: dto.stock });
        }
      }
      if (dto.variantStocks && dto.variantStocks.length > 0) {
        for (const vs of dto.variantStocks) {
          await tx.productVariant.update({
            where: { id: vs.variantId },
            data: { stock: vs.stock },
          });
        }
      }

      // Check current variants
      const activeVariants = await tx.productVariant.findMany({
        where: { productId: id },
        select: { stock: true },
      });

      if (activeVariants.length > 0) {
        // Variant stock is authoritative: product stock is derived sum of variants
        const totalVariantStock = activeVariants.reduce(
          (sum, v) => sum + v.stock,
          0,
        );
        await tx.product.update({
          where: { id },
          data: { stock: totalVariantStock },
        });
      } else if (dto.stock !== undefined) {
        // Without variants: product stock is authoritative
        await tx.product.update({
          where: { id },
          data: { stock: dto.stock },
        });
      }
    });

    for (const evt of stockEvents) {
      this.stockAlertService.evaluateStockChange(evt).catch(() => {});
    }

    const updated = await this.prisma.product.findUnique({
      where: { id },
      include: { variants: true },
    });

    await this.invalidateProductCache(id, existing.slug);

    return {
      success: true,
      message: 'Product stock updated successfully',
      data: updated,
    };
  }
}
