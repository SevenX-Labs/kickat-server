import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtStrategy } from '../../modules/auth/strategies/jwt.strategy';
import { CategoriesController } from '../../modules/categories/categories.controller';
import { CategoriesService } from '../../modules/categories/categories.service';
import { HomeController } from '../../modules/home/home.controller';
import { HomeService } from '../../modules/home/home.service';
import { ProductsController } from '../../modules/products/products.controller';
import { ProductsService } from '../../modules/products/products.service';
import { CustomerActivityService } from '../../modules/recommendation/customer-activity.service';
import { CustomerRecommendationController } from '../../modules/recommendation/customer-recommendation.controller';
import { RecentlyViewedService } from '../../modules/recommendation/recently-viewed.service';
import { RecommendationService } from '../../modules/recommendation/recommendation.service';
import { SearchController } from '../../modules/search/search.controller';
import { SearchService } from '../../modules/search/search.service';
import { UsersController } from '../../modules/users/users.controller';
import { UsersService } from '../../modules/users/users.service';
import { WishlistController } from '../../modules/wishlist/wishlist.controller';
import { WishlistService } from '../../modules/wishlist/wishlist.service';
import { RedisService } from '../redis/redis.service';

const SECRET = 'test-access-secret';
const PRODUCT_ID = '3f0c1f43-6d9b-4a57-9a35-1d1f6a1f0001';
const PET_ID = '3f0c1f43-6d9b-4a57-9a35-1d1f6a1f0002';

const variant = { id: 'var-1', productId: PRODUCT_ID, name: '1kg', price: 1000, discountPrice: 800, vipPrice: 600, stock: 5 };
const product = {
  id: PRODUCT_ID,
  slug: 'dog-treat',
  name: 'Dog Treat',
  type: 'SIMPLE',
  status: 'ACTIVE',
  deletedAt: null,
  petSpecies: 'DOG',
  categoryId: 'cat-1',
  brand: 'KickAt',
  price: 1000,
  discountPrice: 800,
  vipPrice: 600,
  stock: 5,
  variants: [variant],
};
const users: Record<string, any> = {
  normal: { id: 'normal', isVip: false, isBlocked: false },
  vip: { id: 'vip', isVip: true, isBlocked: false },
};

/** Requests guests can make. */
const PUBLIC_ENDPOINTS = [
  '/home',
  '/products',
  '/products/trending',
  '/products/best-sellers',
  `/products/recommended?petId=${PET_ID}`,
  '/products/dog-treat',
  '/products/dog-treat/variants',
  '/products/dog-treat/related',
  '/categories/dog/products',
  '/search?q=treat',
];

/** Requests that need a login. */
const CUSTOMER_ENDPOINTS = [
  '/products/recommended',
  '/products/buy-again',
  '/customer/products/recommended',
  '/customer/products/recently-viewed',
  '/users/me/recently-viewed',
  '/wishlist',
];

describe('VIP price access over HTTP', () => {
  let app: INestApplication;
  let cache: Map<string, any>;
  const jwt = new JwtService({ secret: SECRET });

  const get = (path: string, who?: 'normal' | 'vip') => {
    const req = request(app.getHttpServer()).get(path);
    return who ? req.set('Authorization', `Bearer ${jwt.sign({ sub: who })}`) : req;
  };

  beforeEach(async () => {
    cache = new Map();
    const createdAt = new Date();
    const viewed = [{ id: 'view-1', createdAt, productId: PRODUCT_ID, product }];
    const saved = { id: 'wish-1', createdAt, productId: PRODUCT_ID, product, variant };
    const none = { findMany: async () => [] };

    const prisma = {
      user: { findUnique: async ({ where }: any) => users[where.id] ?? null },
      pet: {
        findUnique: async () => ({ id: PET_ID, species: 'DOG' }),
        findFirst: async () => ({ id: PET_ID, species: 'DOG' }),
      },
      product: {
        findMany: async () => [product],
        findFirst: async () => product,
        findUnique: async () => product,
        count: async () => 1,
      },
      productVariant: { findMany: async () => [variant], findFirst: async () => variant },
      category: {
        findFirst: async () => ({ id: 'cat-1', name: 'Dog', slug: 'dog' }),
        findMany: async () => [],
      },
      wishlistItem: {
        findMany: async () => [saved],
        findFirst: async () => null,
        create: async () => saved,
        count: async () => 1,
      },
      recentlyViewed: { findMany: async () => viewed },
      recentSearch: { ...none, create: async () => ({}), deleteMany: async () => ({}) },
      orderItem: { findMany: async () => [{ productId: PRODUCT_ID }] },
      cartItem: none,
      banner: none,
      testimonial: none,
    };
    const redis = {
      get: async (key: string) => cache.get(key) ?? null,
      set: async (key: string, value: unknown) => {
        cache.set(key, JSON.parse(JSON.stringify(value)));
      },
      zincrby: async () => '1',
      zrevrange: async () => [],
    };

    const moduleRef = await Test.createTestingModule({
      imports: [PassportModule],
      // Same order as AppModule: /products/trending must win over /products/:id
      controllers: [
        UsersController,
        HomeController,
        SearchController,
        ProductsController,
        WishlistController,
        CustomerRecommendationController,
        CategoriesController,
      ],
      providers: [
        JwtStrategy,
        UsersService,
        HomeService,
        SearchService,
        ProductsService,
        WishlistService,
        RecommendationService,
        RecentlyViewedService,
        CustomerActivityService,
        CategoriesService,
        { provide: PrismaService, useValue: prisma },
        { provide: RedisService, useValue: redis },
        { provide: ConfigService, useValue: { get: (key: string) => (key === 'JWT_ACCESS_SECRET' ? SECRET : undefined) } },
      ],
    })
      .useMocker(() => ({}))
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.init();
  });

  afterEach(() => app.close());

  const expectNoVipPrice = (res: request.Response) => {
    expect(res.status).toBe(200);
    // The product itself must be there, or the check below would prove nothing.
    expect(res.text).toContain('800');
    expect(res.text).not.toContain('vipPrice');
    expect(res.text).not.toContain('600');
  };
  const expectVipPrice = (res: request.Response) => {
    expect(res.status).toBe(200);
    expect(res.text).toContain('"vipPrice":600');
  };

  describe.each(PUBLIC_ENDPOINTS)('GET %s', (path) => {
    it('hides VIP prices from guests', async () => expectNoVipPrice(await get(path)));
    it('hides VIP prices from normal customers', async () => expectNoVipPrice(await get(path, 'normal')));
    it('shows VIP prices to VIP customers', async () => expectVipPrice(await get(path, 'vip')));

    it('never serves a VIP response from cache to a guest, or the reverse', async () => {
      expectVipPrice(await get(path, 'vip'));
      expectNoVipPrice(await get(path));
      expectVipPrice(await get(path, 'vip'));
    });

    it('treats an invalid login token as a guest', async () => {
      expectNoVipPrice(await request(app.getHttpServer()).get(path).set('Authorization', 'Bearer not-a-token'));
    });
  });

  describe.each(CUSTOMER_ENDPOINTS)('GET %s', (path) => {
    it('rejects guests', async () => expect((await get(path)).status).toBe(401));
    it('hides VIP prices from normal customers', async () => expectNoVipPrice(await get(path, 'normal')));
    it('shows VIP prices to VIP customers', async () => expectVipPrice(await get(path, 'vip')));
  });

  describe('POST /wishlist', () => {
    const add = (who: 'normal' | 'vip') =>
      request(app.getHttpServer())
        .post('/wishlist')
        .set('Authorization', `Bearer ${jwt.sign({ sub: who })}`)
        .send({ productId: PRODUCT_ID });

    it('hides VIP prices from normal customers', async () => {
      const res = await add('normal');
      expect(res.status).toBe(201);
      expect(res.text).toContain('800');
      expect(res.text).not.toContain('vipPrice');
    });
    it('shows VIP prices to VIP customers', async () => {
      const res = await add('vip');
      expect(res.status).toBe(201);
      expect(res.text).toContain('"vipPrice":600');
    });
  });

  it('hides VIP prices already stored in caches written before this rule', async () => {
    cache.set('cache:catalog:home:feed', {
      success: true,
      data: { banners: [], categories: [], trendingProducts: [product], bestSellers: [product], testimonials: [] },
    });
    cache.set('cache:product:dog-treat:details', { success: true, product });

    expectNoVipPrice(await get('/home'));
    expectNoVipPrice(await get('/products/dog-treat'));
  });
});
