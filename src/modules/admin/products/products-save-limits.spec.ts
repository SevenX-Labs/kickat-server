import { ServiceUnavailableException } from '@nestjs/common';
import { ProductsService } from './products.service';

const NEW_IMAGES = ['https://cdn/0.jpg', 'https://cdn/1.jpg', 'https://cdn/2.jpg'];
const existing = {
  id: 'p1',
  name: 'Collar',
  slug: 'collar',
  price: 1000,
  images: [],
  variants: [
    { id: 'v1', stock: 5 },
    { id: 'v2', stock: 7 },
  ],
  media: [],
};

function setup() {
  const prisma: any = {
    product: {
      findFirst: jest.fn().mockResolvedValue(existing),
      findUnique: jest.fn().mockResolvedValue(existing),
      update: jest.fn(),
    },
    productMedia: { deleteMany: jest.fn(), create: jest.fn(), createMany: jest.fn() },
    productVariant: {
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue(existing.variants),
      update: jest.fn(),
      deleteMany: jest.fn(),
    },
    $transaction: jest.fn((save) => save(prisma)),
  };
  const upload: any = {
    relocateMultipleToNamespace: jest.fn(async (urls) => urls),
    relocateToNamespace: jest.fn(async (url) => url),
    deleteFilesByUrls: jest.fn(),
  };
  const redis: any = new Proxy({}, { get: () => jest.fn().mockResolvedValue(null) });
  const alerts: any = { evaluateStockChange: jest.fn().mockResolvedValue(undefined) };
  return { prisma, alerts, service: new ProductsService(prisma, upload, alerts, redis) };
}

describe('Saving products with many images and variants', () => {
  it('stores all images in one step', async () => {
    const { prisma, service } = setup();
    await service.updateProduct('p1', { images: NEW_IMAGES } as any);

    expect(prisma.productMedia.create).not.toHaveBeenCalled();
    expect(prisma.productMedia.createMany).toHaveBeenCalledTimes(1);
    expect(prisma.productMedia.createMany.mock.calls[0][0].data).toEqual(
      NEW_IMAGES.map((url, order) => ({ productId: 'p1', type: 'IMAGE', url, thumbnailUrl: null, order })),
    );
  });

  it('reads variant stock in one step and still reports only what changed', async () => {
    const { prisma, alerts, service } = setup();
    await service.updateStock('p1', {
      variantStocks: [
        { variantId: 'v1', stock: 5 },
        { variantId: 'v2', stock: 2 },
      ],
    } as any);

    expect(prisma.productVariant.findUnique).not.toHaveBeenCalled();
    expect(alerts.evaluateStockChange.mock.calls).toEqual([
      [{ productId: 'p1', variantId: 'v2', previousStock: 7, newStock: 2 }],
    ]);
  });

  it('allows 20 seconds, and says that nothing was saved when that is not enough', async () => {
    const { prisma, service } = setup();
    prisma.$transaction.mockRejectedValue(Object.assign(new Error('expired'), { code: 'P2028' }));

    const save = service.updateProduct('p1', { images: NEW_IMAGES } as any);

    await expect(save).rejects.toThrow(ServiceUnavailableException);
    await expect(save).rejects.toThrow(/nothing was saved/);
    expect(prisma.$transaction.mock.calls[0][1]).toMatchObject({ timeout: 20000 });
  });
});
