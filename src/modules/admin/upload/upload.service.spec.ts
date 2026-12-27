import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { MulterFile } from './dto/upload.dto';
import * as fs from 'fs';
import { UploadService } from './upload.service';

describe('UploadService', () => {
  let service: UploadService;

  const mockConfigService = {
    get: jest.fn((key: string) => {
      if (key === 'SUPABASE_STORAGE_BUCKET') return 'upload';
      return null;
    }),
  };

  const createMockFile = (
    sizeInMb: number,
    mimetype: string = 'image/png',
  ): MulterFile => ({
    fieldname: 'file',
    originalname: 'test-image.png',
    encoding: '7bit',
    mimetype,
    size: Math.round(sizeInMb * 1024 * 1024),
    buffer: Buffer.alloc(10), // dummy buffer
  });

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UploadService,
        { provide: ConfigService, useValue: mockConfigService },
      ],
    }).compile();

    service = module.get<UploadService>(UploadService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('Product Image Size Limits (0MB min, 5MB max)', () => {
    it('should accept small product images (e.g. 0.1MB or 1.5MB)', () => {
      const file = createMockFile(0.5);
      expect(() =>
        service.validateFile(file, undefined, undefined, 'product'),
      ).not.toThrow();
    });

    it('should accept a product image up to 5MB', () => {
      const file = createMockFile(4.5);
      expect(() =>
        service.validateFile(file, undefined, undefined, 'product'),
      ).not.toThrow();
    });

    it('should reject a product image larger than 5MB', () => {
      const file = createMockFile(5.5);
      expect(() =>
        service.validateFile(file, undefined, undefined, 'product'),
      ).toThrow(BadRequestException);
      expect(() =>
        service.validateFile(file, undefined, undefined, 'product'),
      ).toThrow(/exceeds the maximum allowed limit of 5 MB for product images/);
    });
  });

  describe('Default / Other Image Size Limits (max 4MB, no minimum)', () => {
    it('should accept a small image (e.g. 0.5MB) for general/category/blog', () => {
      const file = createMockFile(0.5);
      expect(() =>
        service.validateFile(file, undefined, undefined, 'category'),
      ).not.toThrow();
      expect(() =>
        service.validateFile(file, undefined, undefined, 'blog'),
      ).not.toThrow();
      expect(() =>
        service.validateFile(file, undefined, undefined, undefined),
      ).not.toThrow();
    });

    it('should accept an image up to 4MB for general/category/blog', () => {
      const file = createMockFile(3.8);
      expect(() =>
        service.validateFile(file, undefined, undefined, 'category'),
      ).not.toThrow();
    });

    it('should reject an image larger than 4MB for general/category/blog', () => {
      const file = createMockFile(4.2);
      expect(() =>
        service.validateFile(file, undefined, undefined, 'category'),
      ).toThrow(BadRequestException);
      expect(() =>
        service.validateFile(file, undefined, undefined, 'category'),
      ).toThrow(/exceeds the maximum allowed limit of 4 MB/);
    });
  });

  describe('Explicit Override of Size Limits', () => {
    it('should respect custom minSizeMb and maxSizeMb when provided', () => {
      const file = createMockFile(1.5);
      // Explicit override min: 1MB, max: 2MB
      expect(() => service.validateFile(file, 1, 2, 'product')).not.toThrow();
    });
  });

  describe('MIME Type Validation', () => {
    it('should reject non-image file types', () => {
      const pdfFile = createMockFile(2.5, 'application/pdf');
      expect(() =>
        service.validateFile(pdfFile, undefined, undefined, 'product'),
      ).toThrow(BadRequestException);
      expect(() =>
        service.validateFile(pdfFile, undefined, undefined, 'product'),
      ).toThrow(/Invalid file type/);
    });
  });

  describe('When an image cannot be stored', () => {
    const useStorage = (upload: jest.Mock) => {
      (service as any).supabaseClient = {
        storage: {
          from: () => ({
            upload,
            getPublicUrl: (name: string) => ({
              data: { publicUrl: `https://cdn/${name}` },
            }),
          }),
        },
      };
    };
    let writeFile: jest.SpyInstance;

    beforeEach(() => {
      writeFile = jest.spyOn(fs.promises, 'writeFile').mockResolvedValue();
    });
    afterEach(() => {
      expect(writeFile).not.toHaveBeenCalled();
      writeFile.mockRestore();
    });

    it('refuses the upload when no Supabase key is set', async () => {
      const upload = service.uploadSingleFile(createMockFile(0.1));
      await expect(upload).rejects.toThrow(ServiceUnavailableException);
      await expect(upload).rejects.toThrow(/not set up/);
      expect(service.getUploadConfig().config.supabaseConnected).toBe(false);
    });

    it.each([
      ['refuses it', jest.fn().mockResolvedValue({ data: null, error: new Error('Invalid key') })],
      ['cannot be reached', jest.fn().mockRejectedValue(new Error('fetch failed'))],
    ])('reports an error when Supabase %s', async (_case, upload) => {
      useStorage(upload);
      const result = service.uploadSingleFile(createMockFile(0.1));
      await expect(result).rejects.toThrow(ServiceUnavailableException);
      await expect(result).rejects.toThrow(/could not be uploaded/);
    });

    it('returns the Supabase address when the upload works', async () => {
      useStorage(jest.fn().mockResolvedValue({ data: {}, error: null }));
      const result = await service.uploadSingleFile(createMockFile(0.1), undefined, undefined, 'products');
      expect(result.url).toMatch(/^https:\/\/cdn\/products\//);
      expect(result.storageProvider).toBe('supabase');
    });
  });

  describe('getUploadConfig', () => {
    it('should return product limits when type is product', () => {
      const res = service.getUploadConfig('product');
      expect(res.success).toBe(true);
      expect(res.config.minFileSizeMb).toBe(0);
      expect(res.config.maxFileSizeMb).toBe(5);
      expect(res.config.product.minFileSizeMb).toBe(0);
      expect(res.config.product.maxFileSizeMb).toBe(5);
    });

    it('should return default limits when type is not product', () => {
      const res = service.getUploadConfig('category');
      expect(res.success).toBe(true);
      expect(res.config.minFileSizeMb).toBe(0);
      expect(res.config.maxFileSizeMb).toBe(4);
      expect(res.config.allElse.minFileSizeMb).toBe(0);
      expect(res.config.allElse.maxFileSizeMb).toBe(4);
    });
  });

  describe('File Deletion Methods', () => {
    it('should extract storage path from Supabase URL', () => {
      const url =
        'https://mspqduxvrypexahkkxjz.supabase.co/storage/v1/object/public/upload/product/123-test.png';
      const parsed = service.extractStoragePath(url);
      expect(parsed).toEqual({
        provider: 'supabase',
        bucket: 'upload',
        path: 'product/123-test.png',
      });
    });

    it('should extract storage path from local uploads URL', () => {
      const url = 'http://localhost:3000/uploads/product/456-test.png';
      const parsed = service.extractStoragePath(url);
      expect(parsed).toEqual({
        provider: 'local',
        path: 'product/456-test.png',
      });
    });

    it('should return null for external unmanaged URLs', () => {
      const url = 'https://images.unsplash.com/photo-123456';
      const parsed = service.extractStoragePath(url);
      expect(parsed).toBeNull();
    });

    it('should gracefully handle null or invalid URLs in deleteFileByUrl', async () => {
      expect(await service.deleteFileByUrl(null)).toBe(false);
      expect(await service.deleteFileByUrl('')).toBe(false);
      expect(
        await service.deleteFileByUrl('https://external.com/pic.jpg'),
      ).toBe(false);
    });

    it('should handle batch deletion with deleteFilesByUrls', async () => {
      const urls = [
        'https://mspqduxvrypexahkkxjz.supabase.co/storage/v1/object/public/upload/product/test-1.png',
        'https://mspqduxvrypexahkkxjz.supabase.co/storage/v1/object/public/upload/product/test-2.png',
        'https://external.com/pic.jpg', // ignored
        null,
      ];

      // In unit test environment without supabaseClient, these fall to local check
      const count = await service.deleteFilesByUrls(urls);
      expect(typeof count).toBe('number');
    });
  });

  describe('Storage Namespaces & Relocation', () => {
    it('resolveFolderPrefix should strictly map to categories/, products/, blogs/ and never general/', () => {
      expect(service.resolveFolderPrefix('category')).toBe('categories/');
      expect(service.resolveFolderPrefix('categories')).toBe('categories/');
      expect(service.resolveFolderPrefix('product')).toBe('products/');
      expect(service.resolveFolderPrefix('products')).toBe('products/');
      expect(service.resolveFolderPrefix('blog')).toBe('blogs/');
      expect(service.resolveFolderPrefix('blogs')).toBe('blogs/');
      // When undefined or arbitrary, must NEVER return general/
      expect(service.resolveFolderPrefix(undefined)).toBe('categories/');
      expect(service.resolveFolderPrefix('arbitrary_unknown')).toBe(
        'categories/',
      );
    });

    it('relocateToNamespace should return external URLs unchanged', async () => {
      const externalUrl = 'https://images.unsplash.com/photo-123456';
      const result = await service.relocateToNamespace(
        externalUrl,
        'categories',
      );
      expect(result).toBe(externalUrl);
    });

    it('relocateToNamespace should return url unchanged if already in target namespace', async () => {
      const alreadyInCategory =
        'https://mspqduxvrypexahkkxjz.supabase.co/storage/v1/object/public/upload/categories/test.png';
      const result = await service.relocateToNamespace(
        alreadyInCategory,
        'categories',
      );
      expect(result).toBe(alreadyInCategory);
    });

    it('relocateToNamespace should guard against path traversal attempts', async () => {
      const traversalUrl = 'http://localhost:3000/uploads/../../secret.txt';
      const result = await service.relocateToNamespace(
        traversalUrl,
        'categories',
      );
      expect(result).toBe(traversalUrl);
    });

    it('relocateToNamespace should handle null or empty url gracefully', async () => {
      expect(await service.relocateToNamespace(null, 'categories')).toBeNull();
      expect(await service.relocateToNamespace('', 'categories')).toBeNull();
    });

    it('relocateMultipleToNamespace should process multiple URLs in batch', async () => {
      const urls = [
        'https://mspqduxvrypexahkkxjz.supabase.co/storage/v1/object/public/upload/products/img1.png',
        'https://images.unsplash.com/photo-1',
        null,
      ];
      const results = await service.relocateMultipleToNamespace(
        urls,
        'products',
      );
      expect(results.length).toBe(2);
      expect(results[0]).toBe(urls[0]);
      expect(results[1]).toBe(urls[1]);
    });
  });
});
