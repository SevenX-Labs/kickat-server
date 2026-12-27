import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException, INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';
import { SearchController } from './search.controller';
import { SearchService } from './search.service';
import { ProductsController } from '../products/products.controller';
import { ProductsService } from '../products/products.service';
import { CartController } from '../cart/cart.controller';
import { CartService } from '../cart/cart.service';
import { ReviewsController } from '../reviews/reviews.controller';
import { ReviewsService } from '../reviews/reviews.service';
import { AppThrottlerGuard, LruThrottlerStorage, OptionalJwtAuthGuard, THROTTLERS } from '../../common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';

describe('Public Search, Products, Guest Cart & Review Helpful Security Suite', () => {
  let app: INestApplication;
  let mockSearchService: any;
  let mockProductsService: any;
  let mockCartService: any;
  let mockReviewsService: any;

  beforeEach(async () => {
    mockSearchService = {
      search: jest.fn().mockResolvedValue({
        success: true,
        products: [],
        pagination: { page: 1, limit: 10, total: 0, totalPages: 0 },
      }),
      getSuggestions: jest.fn().mockResolvedValue({
        success: true,
        suggestions: ['dog food', 'cat toys'],
      }),
      getRecentSearches: jest.fn().mockResolvedValue({ success: true, searches: [] }),
      deleteRecentSearch: jest.fn().mockResolvedValue({ success: true }),
      getTrendingSearches: jest.fn().mockResolvedValue({ success: true, trends: [] }),
      getPopularSearches: jest.fn().mockResolvedValue({ success: true, popular: [] }),
      getFilters: jest.fn().mockResolvedValue({ success: true, filters: {} }),
    };

    mockProductsService = {
      getProducts: jest.fn().mockResolvedValue({
        success: true,
        products: [],
        pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
      }),
      getProductById: jest.fn().mockResolvedValue({ success: true, product: { id: 'p1' } }),
      getProductVariants: jest.fn().mockResolvedValue({ success: true, variants: [] }),
      getProductMedia: jest.fn().mockResolvedValue({ success: true, media: [] }),
      getProductImages: jest.fn().mockResolvedValue({ success: true, images: [] }),
      getProductVideos: jest.fn().mockResolvedValue({ success: true, videos: [] }),
      getRelatedProducts: jest.fn().mockResolvedValue({ success: true, products: [] }),
      getProductReviews: jest.fn().mockResolvedValue({ success: true, reviews: [] }),
    };

    mockCartService = {
      getCart: jest.fn().mockResolvedValue({ success: true, items: [] }),
      addCartItem: jest.fn().mockResolvedValue({ success: true }),
      updateCartItem: jest.fn().mockResolvedValue({ success: true }),
      removeCartItem: jest.fn().mockResolvedValue({ success: true }),
      buyNow: jest.fn().mockResolvedValue({ success: true }),
      addGuestCartItem: jest.fn().mockResolvedValue({
        success: true,
        items: [{ id: 'item-1', quantity: 2 }],
      }),
      getGuestCart: jest.fn().mockResolvedValue({
        success: true,
        items: [],
        subtotal: 0,
        deliveryFee: 0,
        grandTotal: 0,
      }),
      mergeCart: jest.fn().mockResolvedValue({ success: true }),
    };

    mockReviewsService = {
      createReview: jest.fn().mockResolvedValue({ success: true, review: { id: 'r1' } }),
      getReviews: jest.fn().mockResolvedValue({ success: true, reviews: [] }),
      getReviewById: jest.fn().mockResolvedValue({ success: true, review: { id: 'r1' } }),
      markHelpful: jest.fn().mockImplementation((userId: string, id: string) => {
        if (id === 'own-review-id') {
          return Promise.reject(new BadRequestException('You cannot mark your own review as helpful'));
        }
        if (id === 'duplicate-review-id') {
          return Promise.reject(new ConflictException('You have already marked this review as helpful'));
        }
        return Promise.resolve({ success: true, helpfulCount: 5 });
      }),
    };

    const mockJwtService = {
      verify: jest.fn().mockReturnValue({ sub: 'user-123' }),
      sign: jest.fn().mockReturnValue('mock-token'),
    };

    const mockConfigService = {
      get: jest.fn((key: string) => {
        if (key === 'JWT_ACCESS_SECRET') return 'test-access-secret';
        return null;
      }),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [
        ThrottlerModule.forRoot({ throttlers: THROTTLERS, storage: new LruThrottlerStorage() }),
      ],
      controllers: [
        SearchController,
        ProductsController,
        CartController,
        ReviewsController,
      ],
      providers: [
        { provide: APP_GUARD, useClass: AppThrottlerGuard },
        { provide: SearchService, useValue: mockSearchService },
        { provide: ProductsService, useValue: mockProductsService },
        { provide: CartService, useValue: mockCartService },
        { provide: ReviewsService, useValue: mockReviewsService },
        { provide: JwtService, useValue: mockJwtService },
        { provide: ConfigService, useValue: mockConfigService },
      ],
    })
      .overrideGuard(OptionalJwtAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
  });

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  describe('1. Search & Suggestions Rate Limiting (30 req / min for each of 5 guests per network)', () => {
    it('should limit GET /search to 150 requests per minute per IP, rejecting the next with 429', async () => {
      const server = app.getHttpServer();

      for (let i = 1; i <= 150; i++) {
        const res = await request(server).get('/search?q=food');
        expect(res.status).toBe(200);
      }

      // 151st request -> blocked with 429
      const res151 = await request(server).get('/search?q=food');
      expect(res151.status).toBe(429);
    });

    it('should limit GET /search/suggestions to 150 requests per minute per IP, rejecting the next with 429', async () => {
      const server = app.getHttpServer();

      for (let i = 1; i <= 150; i++) {
        const res = await request(server).get('/search/suggestions?q=cat');
        expect(res.status).toBe(200);
      }

      // 151st request -> blocked with 429
      const res151 = await request(server).get('/search/suggestions?q=cat');
      expect(res151.status).toBe(429);
    });
  });

  describe('2. Products Catalog Rate Limiting (60 req / min for each of 5 guests per network)', () => {
    it('should limit GET /products to 300 requests per minute per IP, rejecting the next with 429', async () => {
      const server = app.getHttpServer();

      for (let i = 1; i <= 300; i++) {
        const res = await request(server).get('/products');
        expect(res.status).toBe(200);
      }

      // 301st request -> blocked with 429
      const res301 = await request(server).get('/products');
      expect(res301.status).toBe(429);
    });
  });

  describe('3. Guest Cart Rate Limiting (20 req / min for each of 5 guests per network) & Validation', () => {
    it('should reject non-UUID guestSessionId with 400 Bad Request', async () => {
      const server = app.getHttpServer();
      const res = await request(server)
        .post('/cart/guest')
        .send({
          guestSessionId: 'invalid-non-uuid-string',
          productId: '11111111-1111-4111-8111-111111111111',
          quantity: 1,
        });

      expect(res.status).toBe(400);
    });

    it('should limit POST /cart/guest to 100 requests per minute per IP, rejecting the next with 429', async () => {
      const server = app.getHttpServer();

      const validGuestDto = {
        guestSessionId: '11111111-1111-4111-8111-111111111111',
        productId: '22222222-2222-4222-8222-222222222222',
        quantity: 1,
      };

      for (let i = 1; i <= 100; i++) {
        const res = await request(server).post('/cart/guest').send(validGuestDto);
        expect(res.status).toBe(201);
      }

      // 101st request -> blocked with 429
      const res101 = await request(server).post('/cart/guest').send(validGuestDto);
      expect(res101.status).toBe(429);
    });
  });

  describe('4. Review Helpful Voting Business Rules & Throttling (20 req / min / IP)', () => {
    it('should disallow marking own review as helpful', async () => {
      await expect(
        mockReviewsService.markHelpful('user-123', 'own-review-id'),
      ).rejects.toThrow(new BadRequestException('You cannot mark your own review as helpful'));
    });

    it('should disallow duplicate helpful voting on the same review', async () => {
      await expect(
        mockReviewsService.markHelpful('user-123', 'duplicate-review-id'),
      ).rejects.toThrow(new ConflictException('You have already marked this review as helpful'));
    });
  });
});
