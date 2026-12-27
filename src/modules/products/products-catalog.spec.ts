import { ProductsService } from './products.service';

const row = {
  id: 'p1',
  name: 'Collar',
  type: 'VARIABLE',
  price: 500,
  discountPrice: null,
  isTrending: false,
  variants: [
    { id: 'v1', price: 500, discountPrice: null, stock: 0, imageUrl: null, images: [], isDefault: true },
    { id: 'v2', price: 600, discountPrice: 450, stock: 3, imageUrl: null, images: ['b.jpg'], isDefault: false },
  ],
};

describe('GET /products/catalog', () => {
  const prisma: any = { product: { findMany: jest.fn().mockResolvedValue([row]) } };
  const redis: any = { get: jest.fn().mockResolvedValue(null), set: jest.fn() };
  const service = new ProductsService(prisma, redis);

  it('asks only for active products, and never for the VIP price', async () => {
    await service.getCatalog();
    const query = prisma.product.findMany.mock.calls[0][0];
    expect(query.where).toEqual({ deletedAt: null, status: 'ACTIVE' });
    expect(JSON.stringify(query.select)).not.toMatch(/vipPrice|description/);
  });

  it('shows the variant that can be bought, and leaves out empty fields', async () => {
    const { products, version } = await service.getCatalog();
    expect(products).toEqual([
      {
        id: 'p1',
        name: 'Collar',
        type: 'VARIABLE',
        price: 500,
        variantCount: 2,
        variant: { id: 'v2', price: 600, discountPrice: 450, stock: 3, imageUrl: 'b.jpg' },
      },
    ]);
    expect(version).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe('GET /products/catalog/details', () => {
  it('gives active products as a guest sees them, one page at a time', async () => {
    const product = { ...row, vipPrice: 400, variants: [{ ...row.variants[0], vipPrice: 390 }], media: [] };
    const prisma: any = {
      product: { findMany: jest.fn().mockResolvedValue([product]), count: jest.fn().mockResolvedValue(51) },
    };
    const service = new ProductsService(prisma, {} as any);

    const answer = await service.getCatalogDetails({ page: 2, limit: 50 });

    const query = prisma.product.findMany.mock.calls[0][0];
    expect(query).toMatchObject({ where: { deletedAt: null, status: 'ACTIVE' }, skip: 50, take: 50 });
    expect(answer.meta).toEqual({ total: 51, page: 2, limit: 50, totalPages: 2 });
    expect(answer.products).toHaveLength(1);
    expect(JSON.stringify(answer)).not.toMatch(/400|390/);
  });
});
