import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
import { CacheKeys } from '../../common/redis/cache-keys';
import { sanitizeProductsForCustomer } from '../../common/utils/pricing.util';
import {
  CategoryProductsQueryDto,
  ProductSortEnum,
} from './dto/category-products-query.dto';
import { ProductsTrendingQueryDto } from './dto/products-trending-query.dto';
import { ProductsBestSellersQueryDto } from './dto/products-best-sellers-query.dto';
import { ProductsRecommendedQueryDto } from './dto/products-recommended-query.dto';
import { BlogsQueryDto } from './dto/blogs-query.dto';
import { OrderStatusEnum } from '@prisma/client';
import {
  isBannerLiveNow,
  serializePublicBanner,
} from '../admin/banners/banner-rules.util';

@Injectable()
export class HomeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  /**
   * The home feed cache is shared by every customer and holds VIP prices, so
   * they are removed per request, on the way out.
   */
  private toCustomerHomeFeed<
    P extends Record<string, unknown>,
    T extends { data: { trendingProducts: P[]; bestSellers: P[] } },
  >(feed: T, isVip: boolean) {
    return {
      ...feed,
      data: {
        ...feed.data,
        trendingProducts: sanitizeProductsForCustomer(feed.data.trendingProducts, isVip),
        bestSellers: sanitizeProductsForCustomer(feed.data.bestSellers, isVip),
      },
    };
  }

  /**
   * GET /home (Home feed aggregator)
   */
  async getHomeData(petId?: string, isVip: boolean = false) {
    let petSpeciesFilter: any = undefined;

    if (petId) {
      const pet = await this.prisma.pet.findUnique({
        where: { id: petId },
      });
      if (pet) {
        petSpeciesFilter = pet.species;
      }
    }

    const cacheKey = CacheKeys.homeFeed(petSpeciesFilter);
    const cached = await this.redis.get<any>(cacheKey);
    if (cached) {
      const now = new Date();
      const liveBanners = Array.isArray(cached?.data?.banners)
        ? cached.data.banners
            .filter((b: any) => isBannerLiveNow(b, now))
            .slice(0, 5)
            .map((b: any) => serializePublicBanner(b))
        : [];
      return this.toCustomerHomeFeed(
        { ...cached, data: { ...cached.data, banners: liveBanners } },
        isVip,
      );
    }

    const now = new Date();
    const [rawBanners, categories, trendingProducts, bestSellers, testimonials] =
      await Promise.all([
        this.prisma.banner.findMany({
          where: { isActive: true },
          include: { coupon: true },
          orderBy: { order: 'asc' },
          take: 10,
        }),
        this.prisma.category.findMany({
          where: { isActive: true, parentId: null },
          orderBy: { order: 'asc' },
          take: 8,
        }),
        this.prisma.product.findMany({
          where: {
            isTrending: true,
            ...(petSpeciesFilter && { petSpecies: petSpeciesFilter }),
          },
          orderBy: { rating: 'desc' },
          take: 10,
        }),
        this.prisma.product.findMany({
          where: {
            isBestSeller: true,
            ...(petSpeciesFilter && { petSpecies: petSpeciesFilter }),
          },
          orderBy: { reviewsCount: 'desc' },
          take: 10,
        }),
        this.prisma.testimonial.findMany({
          where: { isActive: true, deletedAt: null },
          orderBy: [{ order: 'asc' }, { createdAt: 'desc' }],
          take: 10,
        }),
      ]);

    const rawLiveBanners = rawBanners
      .filter((b: any) => isBannerLiveNow(b, now))
      .slice(0, 5);
    const publicBanners = rawLiveBanners.map((b: any) => serializePublicBanner(b));

    const result = {
      success: true,
      data: {
        banners: rawLiveBanners,
        categories,
        trendingProducts,
        bestSellers,
        testimonials,
      },
    };

    await this.redis.set(cacheKey, result, 300);
    return this.toCustomerHomeFeed(
      { ...result, data: { ...result.data, banners: publicBanners } },
      isVip,
    );
  }

  /**
   * GET /home/testimonials
   * Public feed of active testimonials for homepage carousel
   */
  async getTestimonials(limit = 10) {
    const cached = await this.redis.get<any>(CacheKeys.testimonials());
    if (cached) return cached;

    const testimonials = await this.prisma.testimonial.findMany({
      where: { isActive: true, deletedAt: null },
      orderBy: [{ order: "asc" }, { createdAt: "desc" }],
      take: limit,
    });

    const result = { success: true, data: testimonials };
    await this.redis.set(CacheKeys.testimonials(), result, 600);
    return result;
  }

  /**
   * GET /home/banners
   * Re-checks banner and coupon dates + usage limits on every read so cached
   * or sleeping-server responses never display expired or exhausted banners.
   */
  async getBanners() {
    const now = new Date();
    let rawBanners: any[] | null = null;
    const cached = await this.redis.get<any>(CacheKeys.banners());
    if (cached && Array.isArray(cached.rawBanners)) {
      rawBanners = cached.rawBanners;
    } else if (cached && Array.isArray(cached.banners) && cached.banners.length > 0 && !cached.rawBanners) {
      // Legacy cache entry shape without coupon relations — bypass once.
      rawBanners = null;
    }

    if (!rawBanners) {
      rawBanners = await this.prisma.banner.findMany({
        where: { isActive: true },
        include: { coupon: true },
        orderBy: [{ order: 'asc' }, { createdAt: 'desc' }],
        take: 10,
      });
      await this.redis.set(CacheKeys.banners(), { rawBanners }, 300);
    }

    const banners = rawBanners
      .filter((b: any) => isBannerLiveNow(b, now))
      .slice(0, 5)
      .map((b: any) => serializePublicBanner(b));

    const firstCouponBanner = banners.find(
      (b) => b.bannerKind === 'COUPON' && b.coupon,
    );

    return {
      success: true,
      banners,
      firstCouponAnnouncement: firstCouponBanner?.coupon?.announcementText ?? null,
    };
  }

  /**
   * GET /categories (Flat list)
   */
  async getCategories() {
    const cached = await this.redis.get<any>(CacheKeys.categoriesFlat());
    if (cached) return cached;

    const categories = await this.prisma.category.findMany({
      where: { isActive: true },
      orderBy: { order: 'asc' },
    });

    const result = { success: true, categories };
    await this.redis.set(CacheKeys.categoriesFlat(), result, 600);
    return result;
  }

  /**
   * GET /categories/tree (Hierarchical tree)
   */
  async getCategoryTree() {
    const cached = await this.redis.get<any>(CacheKeys.categoriesTree());
    if (cached) return cached;

    const categories = await this.prisma.category.findMany({
      where: { isActive: true, parentId: null },
      include: {
        children: {
          where: { isActive: true },
          orderBy: { order: 'asc' },
        },
      },
      orderBy: { order: 'asc' },
    });

    const result = { success: true, categories };
    await this.redis.set(CacheKeys.categoriesTree(), result, 600);
    return result;
  }

  /**
   * GET /categories/:id
   */
  async getCategoryById(id: string) {
    const cacheKey = CacheKeys.categoryById(id);
    const cached = await this.redis.get<any>(cacheKey);
    if (cached) return cached;

    const category = await this.prisma.category.findUnique({
      where: { id },
      include: {
        children: { where: { isActive: true } },
      },
    });

    if (!category) {
      throw new NotFoundException(`Category not found`);
    }

    const result = { success: true, category };
    await this.redis.set(cacheKey, result, 600);
    return result;
  }

  /**
   * GET /categories/:id/products
   */
  async getCategoryProducts(
    categoryId: string,
    query: CategoryProductsQueryDto,
  ) {
    const category = await this.prisma.category.findUnique({
      where: { id: categoryId },
    });

    if (!category) {
      throw new NotFoundException(`Category not found`);
    }

    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;

    const whereCondition: any = {
      categoryId,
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
    };

    let orderByCondition: any = { createdAt: 'desc' };
    if (query.sort === ProductSortEnum.POPULARITY) {
      orderByCondition = { reviewsCount: 'desc' };
    } else if (query.sort === ProductSortEnum.PRICE_ASC) {
      orderByCondition = { price: 'asc' };
    } else if (query.sort === ProductSortEnum.PRICE_DESC) {
      orderByCondition = { price: 'desc' };
    } else if (query.sort === ProductSortEnum.RATING) {
      orderByCondition = { rating: 'desc' };
    }

    const [products, total] = await Promise.all([
      this.prisma.product.findMany({
        where: whereCondition,
        orderBy: orderByCondition,
        skip,
        take: limit,
      }),
      this.prisma.product.count({ where: whereCondition }),
    ]);

    return {
      success: true,
      category: {
        id: category.id,
        name: category.name,
        slug: category.slug,
      },
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      products,
    };
  }

  /**
   * GET /products/trending
   */
  async getTrendingProducts(query: ProductsTrendingQueryDto, isVip: boolean = false) {
    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;

    const whereCondition: any = {
      isTrending: true,
      ...(query.petSpecies ? { petSpecies: query.petSpecies.toUpperCase() as any } : {}),
    };

    const [products, total] = await Promise.all([
      this.prisma.product.findMany({
        where: whereCondition,
        orderBy: { rating: 'desc' },
        skip,
        take: limit,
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
   * GET /products/best-sellers
   */
  async getBestSellers(query: ProductsBestSellersQueryDto, isVip: boolean = false) {
    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;

    const whereCondition: any = {
      isBestSeller: true,
      ...(query.categoryId ? { categoryId: query.categoryId } : {}),
      ...(query.petSpecies ? { petSpecies: query.petSpecies.toUpperCase() as any } : {}),
    };

    const [products, total] = await Promise.all([
      this.prisma.product.findMany({
        where: whereCondition,
        orderBy: { reviewsCount: 'desc' },
        skip,
        take: limit,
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
   * GET /products/recommended
   */
  async getRecommendedProducts(userId?: string, petId?: string, isVip: boolean = false) {
    let targetSpecies: any = undefined;

    if (petId) {
      const pet = await this.prisma.pet.findUnique({ where: { id: petId } });
      if (pet) {
        targetSpecies = pet.species;
      }
    } else if (userId) {
      const firstPet = await this.prisma.pet.findFirst({
        where: { userId },
        orderBy: { createdAt: 'asc' },
      });
      if (firstPet) {
        targetSpecies = firstPet.species;
      }
    } else {
      throw new UnauthorizedException(
        'Authentication token or petId query parameter is required for recommendations',
      );
    }

    const products = await this.prisma.product.findMany({
      where: {
        ...(targetSpecies && { petSpecies: targetSpecies }),
      },
      orderBy: { rating: 'desc' },
      take: 12,
    });

    return {
      success: true,
      products: sanitizeProductsForCustomer(products, isVip),
    };
  }

  /**
   * GET /products/buy-again
   */
  async getBuyAgainProducts(userId: string, limit: number = 10, isVip: boolean = false) {
    const pastOrderItems = await this.prisma.orderItem.findMany({
      where: {
        order: {
          userId,
          orderStatus: {
            notIn: [OrderStatusEnum.CANCELLED],
          },
        },
      },
      orderBy: {
        order: {
          createdAt: 'desc',
        },
      },
      take: Math.max(50, limit * 5),
    });

    // Collect unique product IDs preserving order (most recent first)
    const seenProductIds = new Set<string>();
    const orderedProductIds: string[] = [];

    for (const item of pastOrderItems) {
      if (!seenProductIds.has(item.productId)) {
        seenProductIds.add(item.productId);
        orderedProductIds.push(item.productId);
        if (orderedProductIds.length >= limit) {
          break;
        }
      }
    }

    // Batch-fetch products by collected IDs
    const fetchedProducts = await this.prisma.product.findMany({
      where: { id: { in: orderedProductIds } },
      include: {
        category: { select: { id: true, name: true, slug: true } },
      },
    });

    // Restore the original order
    const productMap = new Map(fetchedProducts.map((p) => [p.id, p]));
    const products: any[] = orderedProductIds
      .map((id) => productMap.get(id))
      .filter(Boolean);

    if (products.length < limit) {
      const remainingLimit = limit - products.length;
      const supplementalProducts = await this.prisma.product.findMany({
        where: {
          id: {
            notIn: Array.from(seenProductIds),
          },
        },
        orderBy: { reviewsCount: 'desc' },
        take: remainingLimit,
        include: {
          category: { select: { id: true, name: true, slug: true } },
        },
      });
      products.push(...supplementalProducts);
    }

    return {
      success: true,
      products: sanitizeProductsForCustomer(products, isVip),
    };
  }

  /**
   * POST /products/buy-again/reorder
   */
  async reorderBuyAgainProduct(
    userId: string,
    productId: string,
    variantId?: string,
    quantity: number = 1,
  ) {
    if (!productId) {
      throw new BadRequestException('productId is required');
    }

    const product = await this.prisma.product.findUnique({
      where: { id: productId },
    });

    const qty = quantity || 1;
    if (!product || product.stock < qty) {
      throw new ConflictException(
        `Product '${product?.name || productId}' is out of stock or discontinued`,
      );
    }

    if (variantId) {
      const variant = await this.prisma.productVariant.findUnique({
        where: { id: variantId },
      });

      if (!variant || variant.stock < qty) {
        throw new ConflictException(
          `Variant '${variant?.name || variantId}' is out of stock or discontinued`,
        );
      }
    }

    await this.prisma.cartItem.upsert({
      where: {
        userId_productId_variantId: {
          userId,
          productId,
          variantId: variantId ?? (undefined as any),
        },
      },
      create: {
        userId,
        productId,
        variantId,
        quantity: qty,
      },
      update: {
        quantity: { increment: qty },
      },
    });

    return {
      success: true,
      message: 'Item added to cart successfully',
      reorderedItemsCount: 1,
    };
  }

  /**
   * GET /blogs
   */
  async getBlogs(query: BlogsQueryDto) {
    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;

    const whereCondition: any = {
      isPublished: true,
      ...(query.category ? { category: { equals: query.category, mode: 'insensitive' } } : {}),
    };

    const [blogs, total] = await Promise.all([
      this.prisma.blogPost.findMany({
        where: whereCondition,
        orderBy: { publishedAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.blogPost.count({ where: whereCondition }),
    ]);

    return {
      success: true,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      blogs,
    };
  }

  /**
   * GET /blogs/categories
   */
  async getBlogCategories() {
    const blogs = await this.prisma.blogPost.findMany({
      where: { isPublished: true },
      select: { category: true },
      distinct: ['category'],
    });

    const categories = blogs
      .map((b) => b.category)
      .filter((cat): cat is string => Boolean(cat));

    return {
      success: true,
      categories,
    };
  }

  /**
   * GET /blogs/:slug
   */
  async getBlogBySlug(slug: string) {
    const blog = await this.prisma.blogPost.findUnique({
      where: { slug },
    });

    if (!blog || !blog.isPublished) {
      throw new NotFoundException(`Blog post not found`);
    }

    return {
      success: true,
      blog,
    };
  }
}
