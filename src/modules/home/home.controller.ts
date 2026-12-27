import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { HomeService } from './home.service';
import { HomeQueryDto } from './dto/home-query.dto';
import { ProductsTrendingQueryDto } from './dto/products-trending-query.dto';
import { ProductsBestSellersQueryDto } from './dto/products-best-sellers-query.dto';
import { ProductsRecommendedQueryDto } from './dto/products-recommended-query.dto';
import { ProductsBuyAgainQueryDto } from './dto/products-buy-again-query.dto';
import { BlogsQueryDto } from './dto/blogs-query.dto';
import { UuidParamDto } from './dto/uuid-param.dto';
import { BlogSlugParamDto } from './dto/blog-slug-param.dto';
import { ReorderDto } from '../orders/dto/reorder.dto';
import { Auth, CurrentUser, OptionalJwtAuthGuard } from '../../common';

@Controller()
export class HomeController {
  constructor(private readonly homeService: HomeService) {}

  /**
   * GET /home
   */
  @UseGuards(OptionalJwtAuthGuard)
  @Get('home')
  async getHome(
    @Query() query: HomeQueryDto,
    @CurrentUser() user?: { isVip?: boolean } | null,
  ) {
    return this.homeService.getHomeData(query.petId, Boolean(user?.isVip));
  }

  /**
   * GET /home/banners
   */
  @Get('home/banners')
  async getBanners() {
    return this.homeService.getBanners();
  }

  /**
   * GET /home/testimonials
   */
  @Get('home/testimonials')
  async getTestimonials(@Query('limit') limit?: string) {
    const parsedLimit = limit && parseInt(limit, 10) > 0 ? parseInt(limit, 10) : 10;
    return this.homeService.getTestimonials(parsedLimit);
  }



  /**
   * GET /products/trending
   */
  @UseGuards(OptionalJwtAuthGuard)
  @Get('products/trending')
  async getTrendingProducts(
    @Query() query: ProductsTrendingQueryDto,
    @CurrentUser() user?: { isVip?: boolean } | null,
  ) {
    return this.homeService.getTrendingProducts(query, Boolean(user?.isVip));
  }

  /**
   * GET /products/best-sellers
   */
  @UseGuards(OptionalJwtAuthGuard)
  @Get('products/best-sellers')
  async getBestSellers(
    @Query() query: ProductsBestSellersQueryDto,
    @CurrentUser() user?: { isVip?: boolean } | null,
  ) {
    return this.homeService.getBestSellers(query, Boolean(user?.isVip));
  }

  /**
   * GET /products/recommended
   */
  @UseGuards(OptionalJwtAuthGuard)
  @Get('products/recommended')
  async getRecommendedProducts(
    @CurrentUser() user?: { id?: string; isVip?: boolean } | null,
    @Query() query?: ProductsRecommendedQueryDto,
  ) {
    return this.homeService.getRecommendedProducts(
      user?.id,
      query?.petId,
      Boolean(user?.isVip),
    );
  }

  /**
   * GET /products/buy-again (Auth Required)
   */
  @Auth()
  @Get('products/buy-again')
  async getBuyAgainProducts(
    @CurrentUser() user: { id: string; isVip?: boolean },
    @Query() query: ProductsBuyAgainQueryDto,
  ) {
    return this.homeService.getBuyAgainProducts(
      user.id,
      query.limit,
      Boolean(user.isVip),
    );
  }

  /**
   * POST /products/buy-again/reorder (Auth Required)
   */
  @Auth()
  @Post('products/buy-again/reorder')
  @HttpCode(HttpStatus.OK)
  async reorderBuyAgain(
    @CurrentUser('id') userId: string,
    @Body() dto: ReorderDto,
  ) {
    return this.homeService.reorderBuyAgainProduct(
      userId,
      dto.productId!,
      dto.variantId,
      dto.quantity,
    );
  }

  /**
   * POST /products/reorder (Auth Required)
   */
  @Auth()
  @Post('products/reorder')
  @HttpCode(HttpStatus.OK)
  async reorderProduct(
    @CurrentUser('id') userId: string,
    @Body() dto: ReorderDto,
  ) {
    return this.homeService.reorderBuyAgainProduct(
      userId,
      dto.productId!,
      dto.variantId,
      dto.quantity,
    );
  }

  /**
   * GET /blogs/categories (Must be above :slug)
   */
  @Get('blogs/categories')
  async getBlogCategories() {
    return this.homeService.getBlogCategories();
  }

  /**
   * GET /blogs
   */
  @Get('blogs')
  async getBlogs(@Query() query: BlogsQueryDto) {
    return this.homeService.getBlogs(query);
  }

  /**
   * GET /blogs/:slug
   */
  @Get('blogs/:slug')
  async getBlogBySlug(@Param() params: BlogSlugParamDto) {
    return this.homeService.getBlogBySlug(params.slug);
  }
}
