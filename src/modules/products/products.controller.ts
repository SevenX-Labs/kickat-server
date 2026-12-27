import { Controller, Get, Header, Param, Query, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser, OptionalJwtAuthGuard } from '../../common';
import { ProductsService } from './products.service';
import { ProductsQueryDto } from './dto/products-query.dto';
import { CatalogDetailsQueryDto } from './dto/catalog-details-query.dto';
import { ProductIdParamDto } from './dto/product-id-param.dto';
import { ProductRelatedQueryDto } from './dto/product-related-query.dto';
import { ProductReviewsQueryDto } from './dto/product-reviews-query.dto';

@Controller('products')
export class ProductsController {
  constructor(private readonly productsService: ProductsService) {}

  /**
   * GET /products (120 req / min / user, 60 req / min / guest)
   */
  @Throttle({
    products: { limit: 60, ttl: 60000 },
    'otp-send-short': { limit: 10000, ttl: 600000 },
    'otp-send-long': { limit: 10000, ttl: 3600000 },
    'otp-verify': { limit: 10000, ttl: 3600000 },
    search: { limit: 10000, ttl: 60000 },
    'guest-cart': { limit: 10000, ttl: 60000 },
    'reviews-helpful': { limit: 10000, ttl: 60000 },
  })
  @UseGuards(OptionalJwtAuthGuard)
  @Get()
  async getProducts(
    @Query() query: ProductsQueryDto,
    @CurrentUser() user?: { isVip?: boolean } | null,
  ) {
    return this.productsService.getProducts(query, Boolean(user?.isVip));
  }

  /**
   * GET /products/catalog (must be above :id)
   * Every active product as a guest sees it, with card and filter fields only
   */
  @Header('Cache-Control', 'public, max-age=60, stale-while-revalidate=300')
  @Get('catalog')
  async getCatalog() {
    return this.productsService.getCatalog();
  }

  /**
   * GET /products/catalog/details?page=&limit= (30 req / min / guest)
   */
  @Throttle({ products: { limit: 30, ttl: 60000 } })
  @Get('catalog/details')
  async getCatalogDetails(@Query() query: CatalogDetailsQueryDto) {
    return this.productsService.getCatalogDetails(query);
  }

  /**
   * GET /products/:id (120 req / min / user)
   */
  @Throttle({ products: { limit: 120, ttl: 60000 } })
  @UseGuards(OptionalJwtAuthGuard)
  @Get(':id')
  async getProductById(
    @Param() params: ProductIdParamDto,
    @CurrentUser() user?: { isVip?: boolean } | null,
  ) {
    return this.productsService.getProductById(params.id, Boolean(user?.isVip));
  }

  /**
   * GET /products/:id/variants (120 req / min / user)
   */
  @Throttle({ products: { limit: 120, ttl: 60000 } })
  @UseGuards(OptionalJwtAuthGuard)
  @Get(':id/variants')
  async getProductVariants(
    @Param() params: ProductIdParamDto,
    @CurrentUser() user?: { isVip?: boolean } | null,
  ) {
    return this.productsService.getProductVariants(params.id, Boolean(user?.isVip));
  }

  /**
   * GET /products/:id/media (120 req / min / user)
   */
  @Throttle({ products: { limit: 120, ttl: 60000 } })
  @Get(':id/media')
  async getProductMedia(@Param() params: ProductIdParamDto) {
    return this.productsService.getProductMedia(params.id);
  }

  /**
   * GET /products/:id/images (120 req / min / user)
   */
  @Throttle({ products: { limit: 120, ttl: 60000 } })
  @Get(':id/images')
  async getProductImages(@Param() params: ProductIdParamDto) {
    return this.productsService.getProductImages(params.id);
  }

  /**
   * GET /products/:id/videos (120 req / min / user)
   */
  @Throttle({ products: { limit: 120, ttl: 60000 } })
  @Get(':id/videos')
  async getProductVideos(@Param() params: ProductIdParamDto) {
    return this.productsService.getProductVideos(params.id);
  }

  /**
   * GET /products/:id/related (120 req / min / user)
   */
  @Throttle({ products: { limit: 120, ttl: 60000 } })
  @UseGuards(OptionalJwtAuthGuard)
  @Get(':id/related')
  async getRelatedProducts(
    @Param() params: ProductIdParamDto,
    @Query() query: ProductRelatedQueryDto,
    @CurrentUser() user?: { isVip?: boolean } | null,
  ) {
    return this.productsService.getRelatedProducts(
      params.id,
      query.limit,
      Boolean(user?.isVip),
    );
  }

  /**
   * GET /products/:id/reviews (120 req / min / user)
   */
  @Throttle({ products: { limit: 120, ttl: 60000 } })
  @Get(':id/reviews')
  async getProductReviews(
    @Param() params: ProductIdParamDto,
    @Query() query: ProductReviewsQueryDto,
  ) {
    return this.productsService.getProductReviews(params.id, query);
  }
}
