import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
import { CacheKeys } from '../../common/redis/cache-keys';
import {
  sanitizeProductForCustomer,
  sanitizeProductsForCustomer,
} from '../../common/utils/pricing.util';
import {
  ProductCatalogSortEnum,
  ProductsQueryDto,
} from './dto/products-query.dto';
import {
  ProductReviewsQueryDto,
  ReviewSortEnum,
} from './dto/product-reviews-query.dto';

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Injectable()
export class ProductsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  private buildProductLookupWhere(idOrSlug: string) {
    return UUID_V4_REGEX.test(idOrSlug)
      ? { id: idOrSlug, deletedAt: null }
      : { slug: idOrSlug, deletedAt: null };
  }

  /**
   * GET /products
   */
  async getProducts(query: ProductsQueryDto, isVip: boolean = false) {
    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;

    const whereCondition: any = {
      deletedAt: null,
      status: 'ACTIVE',
      ...(query.categoryId ? { categoryId: query.categoryId } : {}),
      ...(query.priceMin !== undefined || query.priceMax !== undefined
        ? {
            price: {
              ...(query.priceMin !== undefined && { gte: query.priceMin }),
              ...(query.priceMax !== undefined && { lte: query.priceMax }),
            },
          }
        : {}),
      ...(query.inStock ? { stock: { gt: 0 } } : {}),
      ...(query.brand ? { brand: { contains: query.brand, mode: 'insensitive' } } : {}),
      ...(query.petSpecies ? { petSpecies: query.petSpecies.toUpperCase() as any } : {}),
      ...(query.diet ? { dietaryPreference: query.diet.toUpperCase() as any } : {}),
      ...(query.rating !== undefined ? { rating: { gte: query.rating } } : {}),
    };

    let orderByCondition: any = { createdAt: 'desc' };
    if (query.sort === ProductCatalogSortEnum.POPULARITY) {
      orderByCondition = { reviewsCount: 'desc' };
    } else if (query.sort === ProductCatalogSortEnum.PRICE_ASC) {
      orderByCondition = { price: 'asc' };
    } else if (query.sort === ProductCatalogSortEnum.PRICE_DESC) {
      orderByCondition = { price: 'desc' };
    } else if (query.sort === ProductCatalogSortEnum.RATING) {
      orderByCondition = { rating: 'desc' };
    }

    const [products, total] = await Promise.all([
      this.prisma.product.findMany({
        where: whereCondition,
        orderBy: orderByCondition,
        skip,
        take: limit,
        include: {
          variants: true,
          category: { select: { id: true, name: true, slug: true } },
        },
      }),
      this.prisma.product.count({ where: whereCondition }),
    ]);

    return {
      success: true,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      products: sanitizeProductsForCustomer(products, isVip),
    };
  }

  /**
   * GET /products/:idOrSlug
   */
  async getProductById(idOrSlug: string, isVip: boolean = false) {
    return this.getProductByIdOrSlug(idOrSlug, isVip);
  }

  async getProductByIdOrSlug(idOrSlug: string, isVip: boolean = false) {
    const cacheKey = CacheKeys.productDetails(idOrSlug);
    const cached = await this.redis.get<any>(cacheKey);
    if (cached) {
      return {
        ...cached,
        product: sanitizeProductForCustomer(cached.product, isVip),
      };
    }

    const product = await this.prisma.product.findFirst({
      where: this.buildProductLookupWhere(idOrSlug),
      include: {
        category: true,
        variants: true,
        media: { orderBy: { order: 'asc' } },
      },
    });

    if (!product) {
      throw new NotFoundException(`Product not found`);
    }

    const result = { success: true, product };
    await this.redis.set(cacheKey, result, 1800);
    // Also cache by the other identifier (id vs slug) for cross-lookup hits
    if (product.slug && product.slug !== idOrSlug) {
      await this.redis.set(CacheKeys.productDetails(product.slug), result, 1800);
    }
    if (product.id !== idOrSlug) {
      await this.redis.set(CacheKeys.productDetails(product.id), result, 1800);
    }
    return {
      ...result,
      product: sanitizeProductForCustomer(result.product, isVip),
    };
  }

  /**
   * GET /products/:id/variants
   */
  async getProductVariants(idOrSlug: string, isVip: boolean = false) {
    const product = await this.prisma.product.findFirst({
      where: this.buildProductLookupWhere(idOrSlug),
      select: { id: true },
    });

    if (!product) {
      throw new NotFoundException(`Product not found`);
    }

    const variants = await this.prisma.productVariant.findMany({
      where: { productId: product.id },
    });

    return {
      success: true,
      productId: product.id,
      variants: isVip
        ? variants
        : variants.map((v: any) => {
            if (!v || !('vipPrice' in v)) return v;
            const { vipPrice: _ignored, ...rest } = v;
            return rest;
          }),
    };
  }

  /**
   * GET /products/:id/media
   */
  async getProductMedia(idOrSlug: string) {
    const product = await this.prisma.product.findFirst({
      where: this.buildProductLookupWhere(idOrSlug),
      select: { id: true },
    });

    if (!product) {
      throw new NotFoundException(`Product not found`);
    }

    const media = await this.prisma.productMedia.findMany({
      where: { productId: product.id },
      orderBy: { order: 'asc' },
    });

    return {
      success: true,
      productId: product.id,
      media,
    };
  }

  /**
   * GET /products/:id/images
   */
  async getProductImages(idOrSlug: string) {
    const product = await this.prisma.product.findFirst({
      where: this.buildProductLookupWhere(idOrSlug),
      select: { id: true, imageUrl: true, images: true },
    });

    if (!product) {
      throw new NotFoundException(`Product not found`);
    }

    const mediaImages = await this.prisma.productMedia.findMany({
      where: { productId: product.id, type: 'IMAGE' },
      orderBy: { order: 'asc' },
    });

    return {
      success: true,
      productId: product.id,
      mainImage: product.imageUrl,
      galleryImages: product.images,
      mediaImages,
    };
  }

  /**
   * GET /products/:id/videos
   */
  async getProductVideos(idOrSlug: string) {
    const product = await this.prisma.product.findFirst({
      where: this.buildProductLookupWhere(idOrSlug),
      select: { id: true },
    });

    if (!product) {
      throw new NotFoundException(`Product not found`);
    }

    const videos = await this.prisma.productMedia.findMany({
      where: { productId: product.id, type: 'VIDEO' },
      orderBy: { order: 'asc' },
    });

    return {
      success: true,
      productId: product.id,
      videos,
    };
  }

  /**
   * GET /products/:id/related
   */
  async getRelatedProducts(
    idOrSlug: string,
    limit: number = 10,
    isVip: boolean = false,
  ) {
    const target = await this.prisma.product.findFirst({
      where: this.buildProductLookupWhere(idOrSlug),
    });

    if (!target) {
      throw new NotFoundException(`Product not found`);
    }

    const related = await this.prisma.product.findMany({
      where: {
        deletedAt: null,
        NOT: { id: target.id },
        OR: [
          { categoryId: target.categoryId },
          ...(target.petSpecies ? [{ petSpecies: target.petSpecies }] : []),
        ],
      },
      orderBy: { rating: 'desc' },
      take: limit,
    });

    return {
      success: true,
      productId: target.id,
      relatedProducts: sanitizeProductsForCustomer(related, isVip),
    };
  }

  /**
   * GET /products/:id/reviews
   */
  async getProductReviews(idOrSlug: string, query: ProductReviewsQueryDto) {
    const product = await this.prisma.product.findFirst({
      where: this.buildProductLookupWhere(idOrSlug),
      select: { id: true, rating: true, reviewsCount: true },
    });

    if (!product) {
      throw new NotFoundException(`Product not found`);
    }

    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;

    const whereCondition: any = {
      productId: product.id,
      ...(query.rating ? { rating: query.rating } : {}),
      ...(query.verifiedOnly ? { isVerifiedPurchase: true } : {}),
      ...(query.hasPhotos ? { photos: { isEmpty: false } } : {}),
    };

    let orderByCondition: any = { createdAt: 'desc' };
    if (query.sort === ReviewSortEnum.HELPFUL) {
      orderByCondition = { helpfulCount: 'desc' };
    } else if (query.sort === ReviewSortEnum.HIGHEST) {
      orderByCondition = { rating: 'desc' };
    } else if (query.sort === ReviewSortEnum.LOWEST) {
      orderByCondition = { rating: 'asc' };
    }

    const [reviews, total] = await Promise.all([
      this.prisma.productReview.findMany({
        where: whereCondition,
        orderBy: orderByCondition,
        skip,
        take: limit,
      }),
      this.prisma.productReview.count({ where: whereCondition }),
    ]);

    return {
      success: true,
      productId: product.id,
      summary: {
        averageRating: product.rating,
        totalReviews: product.reviewsCount,
      },
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      reviews,
    };
  }
}
