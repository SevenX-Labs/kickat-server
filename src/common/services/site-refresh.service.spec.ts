import { SiteRefreshService } from './site-refresh.service';

const at = (time: string) => new Date(`2026-12-27T${time}Z`);
const product = (id: string, extra = {}) => ({
  id,
  slug: `slug-${id}`,
  categoryId: 'c1',
  updatedAt: at('10:00:00'),
  variants: [],
  ...extra,
});

describe('SiteRefreshService', () => {
  const env = { ...process.env };
  let prisma: any;
  let redis: any;
  let service: SiteRefreshService;
  let fetchMock: jest.SpyInstance;
  const sent = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));

  beforeEach(() => {
    jest.useFakeTimers();
    process.env.REVALIDATE_SECRET = 'secret';
    process.env.FRONTEND_URL = 'https://shop.test/';
    fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true } as any);
    prisma = {
      product: { findMany: jest.fn().mockResolvedValue([]) },
      category: {
        findMany: jest.fn().mockResolvedValue([{ slug: 'dry-bath', parent: { slug: 'dog' } }]),
      },
    };
    redis = { del: jest.fn().mockResolvedValue(undefined) };
    service = new SiteRefreshService(prisma, redis);
  });
  afterEach(() => {
    service.onModuleDestroy();
    fetchMock.mockRestore();
    jest.useRealTimers();
    process.env = { ...env };
  });

  it('sends 26 saves as one request with only the affected pages', async () => {
    const ids = Array.from({ length: 26 }, (_, i) => `p${i}`);
    prisma.product.findMany.mockResolvedValue(ids.map((id) => product(id)));
    for (const id of ids) {
      service.productsChanged([{ id }]);
      await jest.advanceTimersByTimeAsync(100);
    }
    await jest.advanceTimersByTimeAsync(3_000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://shop.test/api/revalidate');
    const [{ tags, paths }] = sent();
    expect(paths).toHaveLength(26 + 2);
    expect(paths).toEqual(expect.arrayContaining(['/', '/category/dog/dry-bath', '/product/p0']));
    expect(tags).toEqual(
      expect.arrayContaining(['home', 'category:dry-bath', 'category:dog', 'product:p0', 'product:slug-p0']),
    );
    expect(tags).not.toContain('categories');
  });

  it('does not wait forever while saves keep coming', async () => {
    for (let i = 0; i < 12; i++) {
      service.productsChanged([{ id: 'p1' }]);
      await jest.advanceTimersByTimeAsync(1_000);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('also refreshes the old address and the old category', async () => {
    prisma.product.findMany.mockResolvedValue([product('p1', { categoryId: 'c2' })]);
    service.productsChanged([{ id: 'p1', slug: 'old-slug', categoryId: 'c1' }]);
    await service.flush();

    expect(sent()[0].tags).toEqual(expect.arrayContaining(['product:old-slug', 'product:slug-p1']));
    expect(prisma.category.findMany.mock.calls[0][0].where).toEqual({ id: { in: ['c1', 'c2'] } });
  });

  it('finds stock changed by orders, but does not send the same change twice', async () => {
    prisma.product.findMany.mockResolvedValue([product('p1')]);
    await service.findChangedStock();
    await service.flush();
    await service.findChangedStock();
    await service.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    prisma.product.findMany.mockResolvedValue([
      product('p1', { variants: [{ updatedAt: at('10:05:00') }] }),
    ]);
    await service.findChangedStock();
    await service.flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('never fails a save: tries again, then gives up quietly', async () => {
    fetchMock.mockRejectedValue(new Error('website is down'));
    expect(() => service.productsChanged([{ id: 'p1' }])).not.toThrow();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does nothing without a secret, but still clears the cached catalogue', async () => {
    delete process.env.REVALIDATE_SECRET;
    service.categoriesChanged();
    await service.flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(redis.del).toHaveBeenCalledWith('cache:catalog:products');
  });
});
