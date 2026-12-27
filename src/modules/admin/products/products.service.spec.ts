import { StockAlertService } from "../../notifications/stock-alert.service";
import { Test, TestingModule } from '@nestjs/testing';
import { ProductsService } from './products.service';
import { PrismaService } from '../../../prisma/prisma.service';
import { UploadService } from '../upload/upload.service';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  AdminProductSortEnum,
  AdminProductsQueryDto,
  CreateProductDto,
  UpdateProductDto,
} from './dto/admin-product.dto';
import { ProductStatusEnum } from '@prisma/client';

describe('Admin ProductsService', () => {
  let service: ProductsService;
  let prisma: any;
  let uploadService: any;
  
  const createMockUploadService = () => ({

    deleteFileByUrl: jest.fn().mockResolvedValue(true),
    deleteFilesByUrls: jest.fn().mockResolvedValue(1),
    relocateToNamespace: jest.fn((url) => Promise.resolve(url)),
    relocateMultipleToNamespace: jest.fn((urls) => Promise.resolve(urls || [])),
  });

  const createMockPrismaService = () => {
    const mockPrisma: any = {
    product: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      count: jest.fn(),
      updateMany: jest.fn(),
      deleteMany: jest.fn(),
    },
    productVariant: {
      findUnique: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn(),
      update: jest.fn(),
      deleteMany: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
    },
    productMedia: {
      createMany: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn(),
      update: jest.fn(),
      deleteMany: jest.fn(),
    },
    category: {
      findUnique: jest.fn(),
    },
    cartItem: {
      count: jest.fn().mockResolvedValue(0),
    },
    $transaction: jest.fn((callback) => callback(mockPrisma)),
    };
    return mockPrisma;
  };

    const mockStockAlertService = { evaluateStockChange: jest.fn().mockResolvedValue(undefined) };

  beforeEach(() => {
    jest.clearAllMocks();
    prisma = createMockPrismaService();
    uploadService = createMockUploadService();
    const mockRedisService = { get: jest.fn().mockResolvedValue(null), set: jest.fn().mockResolvedValue(undefined), del: jest.fn().mockResolvedValue(undefined), delByPattern: jest.fn().mockResolvedValue(undefined) };
    service = new ProductsService(
      prisma as any,
      uploadService as any,
      mockStockAlertService as any,
      mockRedisService as any,
    );
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getProducts', () => {
    it('should return paginated products with inventory summary and filters', async () => {
      const mockProducts = [
        {
          id: 'prod-1',
          name: 'Super Dog Food',
          slug: 'super-dog-food',
          price: 499,
          stock: 25,
          status: ProductStatusEnum.ACTIVE,
          category: { id: 'cat-1', name: 'Food', slug: 'food' },
          variants: [],
          media: [],
          _count: { reviews: 5, variants: 0 },
        },
      ];

      prisma.product.findMany.mockResolvedValue(mockProducts);
      // count: total, active, draft, inactive, lowStock, outOfStock
      prisma.product.count
        .mockResolvedValueOnce(1) // total
        .mockResolvedValueOnce(1) // active
        .mockResolvedValueOnce(0) // draft
        .mockResolvedValueOnce(0) // inactive
        .mockResolvedValueOnce(0) // lowStock
        .mockResolvedValueOnce(0); // outOfStock

      const query: AdminProductsQueryDto = {
        page: 1,
        limit: 10,
        search: 'Super',
        status: ProductStatusEnum.ACTIVE,
        sort: AdminProductSortEnum.PRICE_ASC,
      };

      const result = await service.getProducts(query);

      expect(result.success).toBe(true);
      expect(result.data.products).toMatchObject(mockProducts);
      expect(result.data.pagination.total).toBe(1);
      expect(result.data.pagination.page).toBe(1);
      expect(result.data.pagination.totalPages).toBe(1);
      expect(result.data.summary.activeCount).toBe(1);
      expect(prisma.product.findMany).toHaveBeenCalled();
    });
  });

  describe('getProductById', () => {
    it('should return single product by UUID including descriptionTitle', async () => {
      const mockProduct = {
        id: '11111111-1111-4111-a111-111111111111',
        name: 'Cat Scratcher',
        slug: 'cat-scratcher',
        descriptionTitle: 'Product Details',
        description: 'Quality sisal cat scratcher',
        materials: '100% natural sisal and solid wood',
        category: { id: 'cat-2', name: 'Toys' },
        variants: [],
        media: [],
        reviews: [],
        _count: { reviews: 0, variants: 0, wishlistItems: 0, cartItems: 0 },
      };

      prisma.product.findFirst.mockResolvedValue(mockProduct);

      const result = await service.getProductById(
        '11111111-1111-4111-a111-111111111111',
      );

      expect(result.success).toBe(true);
      expect(result.data).toMatchObject(mockProduct);
    });

    it('should throw NotFoundException if product not found', async () => {
      prisma.product.findFirst.mockResolvedValue(null);

      await expect(
        service.getProductById('11111111-1111-4111-a111-111111111111'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('createProduct', () => {
    it('should create a product with variants and media in transaction', async () => {
      prisma.category.findUnique.mockResolvedValue({
        id: 'cat-1',
        name: 'Dog Food',
      });
      prisma.product.findUnique.mockResolvedValue(null); // slug is unique

      const createdMock = {
        id: 'new-prod-id',
        name: 'Organic Puppy Food',
        slug: 'organic-puppy-food',
        price: 899,
        stock: 50,
        categoryId: 'cat-1',
        imageUrl: 'https://example.com/image.jpg',
        variants: [{ id: 'var-1', name: '1kg', price: 899, stock: 50 }],
        media: [
          { id: 'med-1', url: 'https://example.com/image.jpg', order: 0 },
        ],
      };

      prisma.product.create.mockResolvedValue(createdMock);

      const dto: CreateProductDto = {
        name: 'Organic Puppy Food',
        price: 899,
        stock: 50,
        categoryId: 'cat-1',
        imageUrl: 'https://example.com/image.jpg',
        variants: [{ name: '1kg', price: 899, stock: 50, shippingWeightKg: 1, shippingLengthCm: 10, shippingBreadthCm: 10, shippingHeightCm: 10 }],
        media: [{ url: 'https://example.com/image.jpg' }],
      };

      const result = await service.createProduct(dto);

      expect(result.success).toBe(true);
      expect(result.message).toBe('Product created successfully');
      expect(result.data).toMatchObject(createdMock);
    });

    it('should throw BadRequestException if categoryId does not exist', async () => {
      prisma.category.findUnique.mockResolvedValue(null);

      const dto: CreateProductDto = {
        name: 'Test Product',
        price: 100,
        categoryId: 'non-existent-cat',
        imageUrl: 'https://example.com/image.jpg',
      };

      await expect(service.createProduct(dto)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('should throw BadRequestException if variant discountPrice >= price', async () => {
      prisma.category.findUnique.mockResolvedValue({ id: 'cat-1' });

      const dto: CreateProductDto = {
        name: 'Test Variant Product',
        price: 1000,
        categoryId: 'cat-1',
        images: ['https://example.com/img1.jpg'],
        variants: [
          { name: 'Var 1', price: 500, discountPrice: 600, stock: 10 },
        ],
      };

      await expect(service.createProduct(dto)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('should reject vipPrice higher than selling price and save valid vipPrice', async () => {
      prisma.category.findUnique.mockResolvedValue({ id: 'cat-1' });
      prisma.product.findUnique.mockResolvedValue(null);

      await expect(
        service.createProduct({
          name: 'Invalid VIP Product',
          price: 1000,
          discountPrice: 800,
          vipPrice: 850,
          categoryId: 'cat-1',
          images: ['https://example.com/img1.jpg'],
        }),
      ).rejects.toThrow(BadRequestException);

      let createdData: any = null;
      prisma.product.create.mockImplementation(({ data }: any) => {
        createdData = data;
        return { id: 'prod-vip', ...data };
      });

      const validRes = await service.createProduct({
        name: 'Valid VIP Product',
        price: 1000,
        discountPrice: 800,
        vipPrice: 699,
        categoryId: 'cat-1',
        images: ['https://example.com/img1.jpg'],
        shippingWeightKg: 0.5,
        shippingLengthCm: 10,
        shippingBreadthCm: 10,
        shippingHeightCm: 10,
      });

      expect(validRes.success).toBe(true);
      expect(createdData.vipPrice).toBe(699);
    });

    it('should throw BadRequestException if duplicate variant SKUs are provided', async () => {
      prisma.category.findUnique.mockResolvedValue({ id: 'cat-1' });

      const dto: CreateProductDto = {
        name: 'Test Duplicate SKU',
        price: 1000,
        categoryId: 'cat-1',
        images: ['https://example.com/img1.jpg'],
        variants: [
          { name: 'Var 1', sku: 'SKU-001', price: 500, stock: 10 },
          { name: 'Var 2', sku: 'SKU-001', price: 600, stock: 15 },
        ],
      };

      await expect(service.createProduct(dto)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('should derive product stock as sum of variant stocks and accept custom attributes', async () => {
      prisma.category.findUnique.mockResolvedValue({ id: 'cat-1' });
      prisma.product.findUnique.mockResolvedValue(null);

      let createdData: any = null;
      prisma.product.create.mockImplementation(({ data }: any) => {
        createdData = data;
        return { id: 'prod-new', ...data };
      });

      const dto: CreateProductDto = {
        name: 'Flexible Spec Product',
        price: 2000,
        categoryId: 'cat-1',
        images: ['https://example.com/img1.jpg'],
        attributes: {
          material: 'Natural Rubber',
          custom: [
            { label: 'Suitable For', value: 'Adult Dogs' },
            { label: 'Washable', value: 'Yes' },
          ],
        },
        variants: [
          { name: 'Small', price: 1000, discountPrice: 899, stock: 30, shippingWeightKg: 0.5, shippingLengthCm: 10, shippingBreadthCm: 10, shippingHeightCm: 10 },
          { name: 'Medium', price: 1500, discountPrice: 1299, stock: 20, shippingWeightKg: 1, shippingLengthCm: 15, shippingBreadthCm: 10, shippingHeightCm: 10 },
        ],
      };

      const result = await service.createProduct(dto);
      expect(result.success).toBe(true);
      expect(createdData.stock).toBe(50); // 30 + 20
      expect(createdData.attributes.custom).toHaveLength(2);
      expect(createdData.imageUrl).toBe('https://example.com/img1.jpg');
    });

    it('should reject more than 5 images', async () => {
      prisma.category.findUnique.mockResolvedValue({ id: 'cat-1' });

      const dto: CreateProductDto = {
        name: 'Too Many Images Product',
        price: 500,
        categoryId: 'cat-1',
        images: Array.from(
          { length: 10 },
          (_, i) => `https://example.com/img${i}.jpg`,
        ),
      };

      await expect(service.createProduct(dto)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('should persist descriptionTitle when provided on product create', async () => {
      prisma.category.findUnique.mockResolvedValue({ id: 'cat-1' });
      prisma.product.findUnique.mockResolvedValue(null);

      let createdData: any = null;
      prisma.product.create.mockImplementation(({ data }: any) => {
        createdData = data;
        return { id: 'prod-new', ...data };
      });

      const dto: CreateProductDto = {
        name: 'Chew Toy',
        price: 299,
        categoryId: 'cat-1',
        shippingWeightKg: 0.5,
        shippingLengthCm: 10,
        shippingBreadthCm: 10,
        shippingHeightCm: 10,
        descriptionTitle: 'Why Your Pet Will Love It',
        description: 'Natural rubber chew toy',
      };

      const result = await service.createProduct(dto);
      expect(result.success).toBe(true);
      expect(createdData.descriptionTitle).toBe('Why Your Pet Will Love It');
      expect(createdData.description).toBe('Natural rubber chew toy');
    });

    it('should set descriptionTitle to null when omitted or empty on product create', async () => {
      prisma.category.findUnique.mockResolvedValue({ id: 'cat-1' });
      prisma.product.findUnique.mockResolvedValue(null);

      let createdData: any = null;
      prisma.product.create.mockImplementation(({ data }: any) => {
        createdData = data;
        return { id: 'prod-new', ...data };
      });

      const dto: CreateProductDto = {
        name: 'Chew Toy Without Title',
        price: 299,
        categoryId: 'cat-1',
        shippingWeightKg: 0.5,
        shippingLengthCm: 10,
        shippingBreadthCm: 10,
        shippingHeightCm: 10,
        description: 'Natural rubber chew toy',
      };

      const result = await service.createProduct(dto);
      expect(result.success).toBe(true);
      expect(createdData.descriptionTitle).toBeNull();
    });

    it('should persist materials when provided on product create', async () => {
      prisma.category.findUnique.mockResolvedValue({ id: 'cat-1' });
      prisma.product.findUnique.mockResolvedValue(null);

      let createdData: any = null;
      prisma.product.create.mockImplementation(({ data }: any) => {
        createdData = data;
        return { id: 'prod-new', ...data };
      });

      const dto: CreateProductDto = {
        name: 'Eco Chew Toy',
        price: 399,
        categoryId: 'cat-1',
        shippingWeightKg: 0.5,
        shippingLengthCm: 10,
        shippingBreadthCm: 10,
        shippingHeightCm: 10,
        materials:
          '100% natural food-grade rubber. Free from BPA and phthalates.',
      };

      const result = await service.createProduct(dto);
      expect(result.success).toBe(true);
      expect(createdData.materials).toBe(
        '100% natural food-grade rubber. Free from BPA and phthalates.',
      );
    });

    it('should set materials to null when omitted on product create', async () => {
      prisma.category.findUnique.mockResolvedValue({ id: 'cat-1' });
      prisma.product.findUnique.mockResolvedValue(null);

      let createdData: any = null;
      prisma.product.create.mockImplementation(({ data }: any) => {
        createdData = data;
        return { id: 'prod-new', ...data };
      });

      const dto: CreateProductDto = {
        name: 'Standard Toy',
        price: 199,
        categoryId: 'cat-1',
        shippingWeightKg: 0.5,
        shippingLengthCm: 10,
        shippingBreadthCm: 10,
        shippingHeightCm: 10,
      };

      const result = await service.createProduct(dto);
      expect(result.success).toBe(true);
      expect(createdData.materials).toBeNull();
    });
  });

  describe('updateProduct', () => {
    it('should update product fields and sync variants and media', async () => {
      const existingProduct = {
        id: 'prod-1',
        name: 'Old Name',
        slug: 'old-name',
        deletedAt: null,
        variants: [{ id: 'var-1' }],
        media: [],
      };

      prisma.product.findFirst.mockResolvedValue(existingProduct);
      prisma.product.findUnique.mockResolvedValue(null); // for ensureUniqueSlug check
      prisma.product.update.mockResolvedValue({});
      prisma.productVariant.deleteMany.mockResolvedValue({ count: 0 });
      prisma.productVariant.update.mockResolvedValue({});
      prisma.productVariant.create.mockResolvedValue({});

      const updatedMock = {
        id: 'prod-1',
        name: 'New Name',
        slug: 'new-name',
        price: 999,
        variants: [{ id: 'var-1', name: 'Updated Var', price: 999 }],
      };
      prisma.product.findUnique.mockResolvedValue(updatedMock);

      const dto: UpdateProductDto = {
        name: 'New Name',
        price: 999,
        variants: [
          { id: 'var-1', name: 'Updated Var', price: 999 },
          { name: 'Brand New Var', price: 1200, stock: 10 },
        ],
      };

      const result = await service.updateProduct('prod-1', dto);

      expect(result.success).toBe(true);
      expect(result.message).toBe('Product updated successfully');
      expect(result.data).toMatchObject(updatedMock);
    });

    it('should throw NotFoundException if product to update does not exist', async () => {
      prisma.product.findFirst.mockResolvedValue(null);

      await expect(
        service.updateProduct('invalid-id', { name: 'New Name' }),
      ).rejects.toThrow(NotFoundException);
    });

    it('should update descriptionTitle when provided', async () => {
      const existingProduct = {
        id: 'prod-1',
        name: 'Chew Toy',
        slug: 'chew-toy',
        deletedAt: null,
        descriptionTitle: 'Old Title',
        variants: [],
        media: [],
      };

      prisma.product.findFirst.mockResolvedValue(existingProduct);
      prisma.product.findUnique.mockResolvedValue({
        id: 'prod-1',
        descriptionTitle: 'Key Features',
      });
      let updatePayload: any = null;
      prisma.product.update.mockImplementation(({ data }: any) => {
        updatePayload = data;
        return { id: 'prod-1', ...data };
      });

      const dto: UpdateProductDto = {
        descriptionTitle: 'Key Features',
      };

      const result = await service.updateProduct('prod-1', dto);
      expect(result.success).toBe(true);
      expect(updatePayload.descriptionTitle).toBe('Key Features');
    });

    it('should clear descriptionTitle when provided as empty string', async () => {
      const existingProduct = {
        id: 'prod-1',
        name: 'Chew Toy',
        slug: 'chew-toy',
        deletedAt: null,
        descriptionTitle: 'Existing Title',
        variants: [],
        media: [],
      };

      prisma.product.findFirst.mockResolvedValue(existingProduct);
      prisma.product.findUnique.mockResolvedValue({
        id: 'prod-1',
        descriptionTitle: null,
      });
      let updatePayload: any = null;
      prisma.product.update.mockImplementation(({ data }: any) => {
        updatePayload = data;
        return { id: 'prod-1', ...data };
      });

      const dto: UpdateProductDto = {
        descriptionTitle: '',
      };

      const result = await service.updateProduct('prod-1', dto);
      expect(result.success).toBe(true);
      expect(updatePayload.descriptionTitle).toBeNull();
    });

    it('should update materials when provided', async () => {
      const existingProduct = {
        id: 'prod-1',
        name: 'Chew Toy',
        slug: 'chew-toy',
        deletedAt: null,
        materials: 'Old materials',
        variants: [],
        media: [],
      };

      prisma.product.findFirst.mockResolvedValue(existingProduct);
      prisma.product.findUnique.mockResolvedValue({
        id: 'prod-1',
        materials: 'Updated materials info',
      });
      let updatePayload: any = null;
      prisma.product.update.mockImplementation(({ data }: any) => {
        updatePayload = data;
        return { id: 'prod-1', ...data };
      });

      const dto: UpdateProductDto = {
        materials: 'Updated materials info',
      };

      const result = await service.updateProduct('prod-1', dto);
      expect(result.success).toBe(true);
      expect(updatePayload.materials).toBe('Updated materials info');
    });

    it('should clear materials when provided as empty string', async () => {
      const existingProduct = {
        id: 'prod-1',
        name: 'Chew Toy',
        slug: 'chew-toy',
        deletedAt: null,
        materials: 'Existing materials',
        variants: [],
        media: [],
      };

      prisma.product.findFirst.mockResolvedValue(existingProduct);
      prisma.product.findUnique.mockResolvedValue({
        id: 'prod-1',
        materials: null,
      });
      let updatePayload: any = null;
      prisma.product.update.mockImplementation(({ data }: any) => {
        updatePayload = data;
        return { id: 'prod-1', ...data };
      });

      const dto: UpdateProductDto = {
        materials: '',
      };

      const result = await service.updateProduct('prod-1', dto);
      expect(result.success).toBe(true);
      expect(updatePayload.materials).toBeNull();
    });

    it('should relocate product images and variant image to products namespace on create', async () => {
      const category = { id: 'cat-1', name: 'Toys' };
      prisma.category.findUnique.mockResolvedValue(category);
      prisma.product.findUnique.mockResolvedValue(null);
      prisma.product.create.mockImplementation(({ data }) =>
        Promise.resolve({ id: 'prod-new', ...data }),
      );

      uploadService.relocateMultipleToNamespace.mockResolvedValueOnce([
        'https://supabase/upload/products/img1.png',
        'https://supabase/upload/products/img2.png',
      ]);
      uploadService.relocateToNamespace.mockResolvedValueOnce(
        'https://supabase/upload/products/var1.png',
      );

      const dto: CreateProductDto = {
        name: 'Leash',
        price: 500,
        categoryId: 'cat-1',
        images: [
          'https://supabase/upload/general/img1.png',
          'https://supabase/upload/general/img2.png',
        ],
        variants: [
          {
            name: 'Red',
            price: 500,
            shippingWeightKg: 0.5,
            shippingLengthCm: 10,
            shippingBreadthCm: 10,
            shippingHeightCm: 10,
            imageUrl: 'https://supabase/upload/general/var1.png',
          },
        ],
      };

      const result = await service.createProduct(dto);
      expect(result.success).toBe(true);
      expect(uploadService.relocateMultipleToNamespace).toHaveBeenCalledWith(
        dto.images,
        'products',
      );
      expect(uploadService.relocateMultipleToNamespace).toHaveBeenCalledWith(
        ['https://supabase/upload/general/var1.png'],
        'products',
      );
    });

    it('multi-image removal: [a, b, c] -> [a, c] should delete only b from storage', async () => {
      const existingProduct = {
        id: 'prod-1',
        name: 'Leash',
        slug: 'leash',
        deletedAt: null,
        images: [
          'https://supabase/upload/products/a.png',
          'https://supabase/upload/products/b.png',
          'https://supabase/upload/products/c.png',
        ],
        variants: [],
        media: [],
      };

      prisma.product.findFirst.mockResolvedValue(existingProduct);
      prisma.product.findUnique.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue(existingProduct);
      uploadService.relocateMultipleToNamespace.mockImplementation((urls) =>
        Promise.resolve(urls),
      );

      const dto: UpdateProductDto = {
        images: [
          'https://supabase/upload/products/a.png',
          'https://supabase/upload/products/c.png',
        ],
      };

      await service.updateProduct('prod-1', dto);

      expect(uploadService.deleteFilesByUrls).toHaveBeenCalledWith([
        'https://supabase/upload/products/b.png',
      ]);
    });

    it('multi-image replacement: [a, b, c] -> [a, new-b, c] should delete only b from storage', async () => {
      const existingProduct = {
        id: 'prod-1',
        name: 'Leash',
        slug: 'leash',
        deletedAt: null,
        images: [
          'https://supabase/upload/products/a.png',
          'https://supabase/upload/products/b.png',
          'https://supabase/upload/products/c.png',
        ],
        variants: [],
        media: [],
      };

      prisma.product.findFirst.mockResolvedValue(existingProduct);
      prisma.product.findUnique.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue(existingProduct);
      uploadService.relocateMultipleToNamespace.mockResolvedValueOnce([
        'https://supabase/upload/products/a.png',
        'https://supabase/upload/products/new-b.png',
        'https://supabase/upload/products/c.png',
      ]);

      const dto: UpdateProductDto = {
        images: [
          'https://supabase/upload/products/a.png',
          'https://supabase/upload/general/new-b.png',
          'https://supabase/upload/products/c.png',
        ],
      };

      await service.updateProduct('prod-1', dto);

      expect(uploadService.deleteFilesByUrls).toHaveBeenCalledWith([
        'https://supabase/upload/products/b.png',
      ]);
    });

    it('multi-image removal: should NOT delete removed gallery image if still referenced by a variant', async () => {
      const existingProduct = {
        id: 'prod-1',
        name: 'Leash',
        slug: 'leash',
        deletedAt: null,
        images: [
          'https://supabase/upload/products/a.png',
          'https://supabase/upload/products/b.png',
        ],
        variants: [
          { id: 'var-1', imageUrl: 'https://supabase/upload/products/b.png' },
        ],
        media: [],
      };

      prisma.product.findFirst.mockResolvedValue(existingProduct);
      prisma.product.findUnique.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue(existingProduct);
      uploadService.relocateMultipleToNamespace.mockImplementation((urls) =>
        Promise.resolve(urls),
      );

      // Remove b.png from gallery, but variant still uses b.png
      const dto: UpdateProductDto = {
        images: ['https://supabase/upload/products/a.png'],
      };

      await service.updateProduct('prod-1', dto);

      expect(uploadService.deleteFilesByUrls).not.toHaveBeenCalled();
    });
  });

  describe('deleteProduct', () => {
    it('should soft-delete product and clean up associated images', async () => {
      prisma.product.findUnique.mockResolvedValue({
        id: 'prod-1',
        deletedAt: null,
        imageUrl: 'https://supabase/upload/product/main.png',
        images: ['https://supabase/upload/product/g1.png'],
        media: [
          { url: 'https://supabase/upload/product/m1.png', thumbnailUrl: null },
        ],
        variants: [{ imageUrl: 'https://supabase/upload/product/v1.png' }],
      });
      prisma.product.update.mockResolvedValue({});

      const result = await service.deleteProduct('prod-1', false);

      expect(result.success).toBe(true);
      expect(result.message).toBe('Product soft-deleted successfully');
      expect(prisma.product.update).toHaveBeenCalledWith({
        where: { id: 'prod-1' },
        data: { deletedAt: expect.any(Date) },
      });
      expect(uploadService.deleteFilesByUrls).toHaveBeenCalledWith([
        'https://supabase/upload/product/main.png',
        'https://supabase/upload/product/g1.png',
        'https://supabase/upload/product/m1.png',
        'https://supabase/upload/product/v1.png',
      ]);
    });

    it('should permanently delete product and clean up associated images', async () => {
      prisma.product.findUnique.mockResolvedValue({
        id: 'prod-1',
        deletedAt: null,
        imageUrl: 'https://supabase/upload/product/main.png',
        images: [],
        media: [],
        variants: [],
      });
      prisma.product.delete.mockResolvedValue({});

      const result = await service.deleteProduct('prod-1', true);

      expect(result.success).toBe(true);
      expect(result.message).toBe('Product permanently deleted');
      expect(prisma.product.delete).toHaveBeenCalledWith({
        where: { id: 'prod-1' },
      });
      expect(uploadService.deleteFilesByUrls).toHaveBeenCalledWith([
        'https://supabase/upload/product/main.png',
      ]);
    });
  });

  describe('updateProductStatus', () => {
    it('should update status of a single product', async () => {
      prisma.product.findFirst.mockResolvedValue({
        id: 'prod-1',
        deletedAt: null,
      });
      prisma.product.update.mockResolvedValue({
        id: 'prod-1',
        name: 'Product 1',
        slug: 'product-1',
        status: ProductStatusEnum.INACTIVE,
        updatedAt: new Date(),
      });

      const result = await service.updateProductStatus('prod-1', {
        status: ProductStatusEnum.INACTIVE,
      });

      expect(result.success).toBe(true);
      expect(result.data.status).toBe(ProductStatusEnum.INACTIVE);
    });
  });

  describe('bulkUpdateStatus', () => {
    it('should update status for multiple products', async () => {
      prisma.product.updateMany.mockResolvedValue({ count: 3 });

      const result = await service.bulkUpdateStatus({
        productIds: ['id-1', 'id-2', 'id-3'],
        status: ProductStatusEnum.ACTIVE,
      });

      expect(result.success).toBe(true);
      expect(result.data.updatedCount).toBe(3);
      expect(prisma.product.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['id-1', 'id-2', 'id-3'] },
          deletedAt: null,
        },
        data: { status: ProductStatusEnum.ACTIVE },
      });
    });
  });

  describe('bulkDelete', () => {
    it('should bulk soft-delete products', async () => {
      prisma.product.updateMany.mockResolvedValue({ count: 2 });

      const result = await service.bulkDelete({
        productIds: ['id-1', 'id-2'],
        permanent: false,
      });

      expect(result.success).toBe(true);
      expect(result.data.deletedCount).toBe(2);
      expect(prisma.product.updateMany).toHaveBeenCalled();
    });
  });

  describe('updateStock', () => {
    it('should update stock for product and variants', async () => {
      prisma.product.findFirst.mockResolvedValue({
        id: 'prod-1',
        deletedAt: null,
      });
      prisma.product.update.mockResolvedValue({});
      prisma.productVariant.update.mockResolvedValue({});
      prisma.product.findUnique.mockResolvedValue({
        id: 'prod-1',
        stock: 100,
        variants: [{ id: 'var-1', stock: 50 }],
      });

      const result = await service.updateStock('prod-1', {
        stock: 100,
        variantStocks: [{ variantId: 'var-1', stock: 50 }],
      });

      expect(result.success).toBe(true);
      expect(result.data?.stock).toBe(100);
    });
  });

    describe("Simple and Variable Product Business Rules & Hardening", () => {
      it("should reject creating SIMPLE product with variants", async () => {
        prisma.category.findUnique.mockResolvedValue({ id: "cat-1" });
        await expect(
          service.createProduct({
            name: "Simple Dog Bowl",
            price: 299,
            categoryId: "cat-1",
            type: "SIMPLE" as any,
            variants: [
              { name: "Small", price: 299, stock: 10 },
            ],
          }),
        ).rejects.toThrow(BadRequestException);
      });

      it("should reject creating VARIABLE product with 0 variants", async () => {
        prisma.category.findUnique.mockResolvedValue({ id: "cat-1" });
        await expect(
          service.createProduct({
            name: "Variable Dog Collar",
            price: 499,
            categoryId: "cat-1",
            type: "VARIABLE" as any,
            variants: [],
          }),
        ).rejects.toThrow(BadRequestException);
      });

      it("should reject request with multiple default variants for a variable product", async () => {
        prisma.category.findUnique.mockResolvedValue({ id: "cat-1" });
        await expect(
          service.createProduct({
            name: "Multi Default Collar",
            price: 499,
            categoryId: "cat-1",
            variants: [
              { name: "Red", price: 499, stock: 10, isDefault: true },
              { name: "Blue", price: 499, stock: 10, isDefault: true },
            ],
          }),
        ).rejects.toThrow(BadRequestException);
      });

      it("should automatically set first variant as default if no default specified", async () => {
        prisma.category.findUnique.mockResolvedValue({ id: "cat-1" });
        prisma.product.create.mockImplementation((args: any) =>
          Promise.resolve({
            id: "prod-auto-default",
            ...args.data,
          }),
        );

        await service.createProduct({
          name: "Auto Default Belt",
          price: 199,
          categoryId: "cat-1",
          variants: [
            { name: "Small", price: 199, stock: 5, isDefault: false, shippingWeightKg: 0.5, shippingLengthCm: 10, shippingBreadthCm: 10, shippingHeightCm: 10 },
            { name: "Large", price: 299, stock: 5, isDefault: false, shippingWeightKg: 1, shippingLengthCm: 15, shippingBreadthCm: 10, shippingHeightCm: 10 },
          ],
        });

        expect(prisma.product.create).toHaveBeenCalled();
        const createCall = prisma.product.create.mock.calls[0][0];
        expect(createCall.data.variants.create[0].isDefault).toBe(true);
        expect(createCall.data.variants.create[1].isDefault).toBe(false);
      });

      it("should detect and reject duplicate attribute combinations regardless of key order", async () => {
        prisma.category.findUnique.mockResolvedValue({ id: "cat-1" });
        await expect(
          service.createProduct({
            name: "T-Shirt",
            price: 399,
            categoryId: "cat-1",
            variants: [
              { name: "V1", price: 399, stock: 5, attributes: { Color: "Black", Size: "XL" }, shippingWeightKg: 1, shippingLengthCm: 10, shippingBreadthCm: 10, shippingHeightCm: 10 },
              { name: "V2", price: 399, stock: 5, attributes: { Size: "XL", Color: "Black" }, shippingWeightKg: 1, shippingLengthCm: 10, shippingBreadthCm: 10, shippingHeightCm: 10 },
            ],
          }),
        ).rejects.toThrow(BadRequestException);
      });

      it("should reject cross-product image references on variant create/update", async () => {
        prisma.category.findUnique.mockResolvedValue({ id: "cat-1" });
        prisma.productMedia.findFirst.mockResolvedValue({ id: "med-1", productId: "other-prod" });
        await expect(
          service.createProduct({
            name: "Harness",
            price: 599,
            categoryId: "cat-1",
            variants: [
              { name: "Red", price: 599, stock: 5, shippingWeightKg: 1, shippingLengthCm: 10, shippingBreadthCm: 10, shippingHeightCm: 10, images: ["/uploads/other-prod-image.jpg"] },
            ],
          }),
        ).rejects.toThrow(BadRequestException);
      });

      it("should reject unsafe VARIABLE to SIMPLE conversion when cart references exist", async () => {
        prisma.product.findFirst.mockResolvedValue({
          id: "prod-var",
          type: "VARIABLE",
          price: 500,
          discountPrice: null,
          variants: [{ id: "var-1", name: "Red", price: 500, stock: 10 }],
          media: [],
        });
        prisma.cartItem.count.mockResolvedValue(2);

        await expect(
          service.updateProduct("prod-var", {
            type: "SIMPLE" as any,
          }),
        ).rejects.toThrow(BadRequestException);
      });
    });

});
