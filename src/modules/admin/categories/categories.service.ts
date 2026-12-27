import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { SiteRefreshService } from '../../../common/services/site-refresh.service';
import { RedisService } from '../../../common/redis/redis.service';
import { CacheKeys } from '../../../common/redis/cache-keys';
import { UploadService } from '../upload/upload.service';
import {
  AdminCategoriesQueryDto,
  AdminCategorySortEnum,
  CreateCategoryDto,
  ReorderCategoriesDto,
  UpdateCategoryDto,
  UpdateCategoryStatusDto,
} from './dto/admin-category.dto';

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Injectable()
export class CategoriesService {
  /**
   * Helper to recursively gather category ID and all descendant subcategory IDs
   */
  private async getDescendantCategoryIds(
    rootCategoryId: string,
    includeSoftDeleted: boolean = false,
  ): Promise<string[]> {
    const categoryIds: string[] = [rootCategoryId];
    const visited = new Set<string>([rootCategoryId]);

    const getChildren = async (parentIds: string[]) => {
      if (parentIds.length === 0) return;
      const children = await this.prisma.category.findMany({
        where: {
          parentId: { in: parentIds },
          ...(!includeSoftDeleted && { deletedAt: null }),
        },
        select: { id: true },
      });
      const unvisitedChildren = children.filter((c) => !visited.has(c.id));
      if (unvisitedChildren.length > 0) {
        const childIds = unvisitedChildren.map((c) => c.id);
        for (const cid of childIds) {
          visited.add(cid);
          categoryIds.push(cid);
        }
        await getChildren(childIds);
      }
    };

    await getChildren([rootCategoryId]);
    return categoryIds;
  }

  private readonly logger = new Logger(CategoriesService.name);

  @Optional()
  @Inject(SiteRefreshService)
  private readonly siteRefresh?: SiteRefreshService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly uploadService: UploadService,
    private readonly redis: RedisService,
  ) {}

  private async invalidateCategoryCache(categoryId?: string) {
    this.siteRefresh?.categoriesChanged();
    const keys = [
      CacheKeys.categoriesFlat(),
      CacheKeys.categoriesTree(),
    ];
    if (categoryId) keys.push(CacheKeys.categoryById(categoryId));
    await this.redis.del(keys);
    await this.redis.delByPattern('cache:catalog:home:feed*');
  }

  /**
   * Helper to generate a URL-safe kebab-case slug
   */
  private generateSlug(text: string): string {
    return text
      .toLowerCase()
      .trim()
      .replace(/[^\w\s-]/g, '')
      .replace(/[\s_-]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  /**
   * Helper to ensure unique slug for category
   */
  private async ensureUniqueSlug(
    baseSlug: string,
    excludeCategoryId?: string,
  ): Promise<string> {
    let slug = this.generateSlug(baseSlug);
    let counter = 1;

    while (true) {
      const existing = await this.prisma.category.findUnique({
        where: { slug },
        select: { id: true },
      });

      if (
        !existing ||
        (excludeCategoryId && existing.id === excludeCategoryId)
      ) {
        return slug;
      }

      slug = `${this.generateSlug(baseSlug)}-${counter}`;
      counter++;
    }
  }

  /**
   * GET /api/v1/admin/categories
   * List all categories (flat or tree) with filters and summary stats
   */
  async getCategories(query: AdminCategoriesQueryDto = {}) {
    if (query.tree) {
      return this.getCategoryTree();
    }

    const where: any = {
      deletedAt: null,
    };

    if (query.search && query.search.trim()) {
      const s = query.search.trim();
      where.OR = [
        { name: { contains: s, mode: 'insensitive' } },
        { slug: { contains: s, mode: 'insensitive' } },
      ];
    }

    if (query.isActive !== undefined) {
      where.isActive = query.isActive;
    }

    if (query.parentId !== undefined) {
      where.parentId = query.parentId;
    }

    if (query.isRoot) {
      where.parentId = null;
    }

    let orderBy: any = { order: 'asc' };
    switch (query.sort) {
      case AdminCategorySortEnum.ORDER_DESC:
        orderBy = { order: 'desc' };
        break;
      case AdminCategorySortEnum.NAME_ASC:
        orderBy = { name: 'asc' };
        break;
      case AdminCategorySortEnum.NAME_DESC:
        orderBy = { name: 'desc' };
        break;
      case AdminCategorySortEnum.CREATED_AT_DESC:
        orderBy = { createdAt: 'desc' };
        break;
      case AdminCategorySortEnum.CREATED_AT_ASC:
        orderBy = { createdAt: 'asc' };
        break;
      case AdminCategorySortEnum.ORDER_ASC:
      default:
        orderBy = { order: 'asc' };
        break;
    }

    const [categories, total, rootCount, subCount, activeCount, inactiveCount] =
      await Promise.all([
        this.prisma.category.findMany({
          where,
          orderBy,
          include: {
            parent: {
              select: { id: true, name: true, slug: true },
            },
            _count: {
              select: {
                products: { where: { deletedAt: null } },
                children: { where: { deletedAt: null } },
              },
            },
          },
        }),
        this.prisma.category.count({ where }),
        this.prisma.category.count({
          where: { deletedAt: null, parentId: null },
        }),
        this.prisma.category.count({
          where: { deletedAt: null, parentId: { not: null } },
        }),
        this.prisma.category.count({
          where: { deletedAt: null, isActive: true },
        }),
        this.prisma.category.count({
          where: { deletedAt: null, isActive: false },
        }),
      ]);

    const formatted = await Promise.all(
      categories.map(async (cat) => {
        const descendantIds = await this.getDescendantCategoryIds(cat.id);
        const aggregatedCount = await this.prisma.product.count({
          where: { categoryId: { in: descendantIds }, deletedAt: null },
        });
        return {
          id: cat.id,
          name: cat.name,
          slug: cat.slug,
          imageUrl: cat.imageUrl,
          parentId: cat.parentId,
          parent: cat.parent,
          isActive: cat.isActive,
          order: cat.order,
          productsCount: aggregatedCount ?? (cat._count as any)?.products ?? 0,
          subcategoriesCount: cat._count.children,
          createdAt: cat.createdAt,
          updatedAt: cat.updatedAt,
        };
      }),
    );

    return {
      success: true,
      data: {
        categories: formatted,
        summary: {
          totalCategories: total,
          rootCategoriesCount: rootCount,
          subCategoriesCount: subCount,
          activeCount,
          inactiveCount,
        },
      },
    };
  }

  /**
   * GET /api/v1/admin/categories/tree
   * Get category tree hierarchy (root categories with nested children)
   */
  async getCategoryTree() {
    const categories = await this.prisma.category.findMany({
      where: {
        parentId: null,
        deletedAt: null,
      },
      orderBy: { order: 'asc' },
      include: {
        children: {
          where: { deletedAt: null },
          orderBy: { order: 'asc' },
          include: {
            _count: {
              select: {
                products: { where: { deletedAt: null } },
              },
            },
          },
        },
        _count: {
          select: {
            products: { where: { deletedAt: null } },
            children: { where: { deletedAt: null } },
          },
        },
      },
    });

    const formattedTree = await Promise.all(
      categories.map(async (cat) => {
        const rootDescendantIds = await this.getDescendantCategoryIds(cat.id);
        const rootCount = (await this.prisma.product.count({
          where: { categoryId: { in: rootDescendantIds }, deletedAt: null },
        })) ?? (cat._count as any)?.products ?? 0;

        const children = await Promise.all(
          cat.children.map(async (child) => {
            const childDescendantIds = await this.getDescendantCategoryIds(child.id);
            const childCount = (await this.prisma.product.count({
              where: { categoryId: { in: childDescendantIds }, deletedAt: null },
            })) ?? (child._count as any)?.products ?? 0;
            return {
              id: child.id,
              name: child.name,
              slug: child.slug,
              imageUrl: child.imageUrl,
              parentId: child.parentId,
              isActive: child.isActive,
              order: child.order,
              productsCount: childCount,
              createdAt: child.createdAt,
              updatedAt: child.updatedAt,
            };
          }),
        );

        return {
          id: cat.id,
          name: cat.name,
          slug: cat.slug,
          imageUrl: cat.imageUrl,
          isActive: cat.isActive,
          order: cat.order,
          productsCount: rootCount,
          subcategoriesCount: cat._count.children,
          children,
          createdAt: cat.createdAt,
          updatedAt: cat.updatedAt,
        };
      }),
    );

    return {
      success: true,
      data: {
        tree: formattedTree,
        totalRootCategories: categories.length,
      },
    };
  }

  /**
   * GET /api/v1/admin/categories/:id
   * Get single category details with parent, subcategories, and product metrics
   */
  async getCategoryById(idOrSlug: string) {
    const isUuid = UUID_V4_REGEX.test(idOrSlug);

    const category = await this.prisma.category.findFirst({
      where: {
        ...(isUuid ? { id: idOrSlug } : { slug: idOrSlug }),
        deletedAt: null,
      },
      include: {
        parent: true,
        children: {
          where: { deletedAt: null },
          orderBy: { order: 'asc' },
          include: {
            _count: {
              select: {
                products: { where: { deletedAt: null } },
              },
            },
          },
        },
        _count: {
          select: {
            products: { where: { deletedAt: null } },
            children: { where: { deletedAt: null } },
          },
        },
      },
    });

    if (!category) {
      throw new NotFoundException('Category not found');
    }

    const descendantIds = await this.getDescendantCategoryIds(category.id);
    const aggregatedProductsCount = (await this.prisma.product.count({
      where: { categoryId: { in: descendantIds }, deletedAt: null },
    })) ?? (category._count as any)?.products ?? 0;

    const childrenFormatted = await Promise.all(
      category.children.map(async (c) => {
        const childDescendantIds = await this.getDescendantCategoryIds(c.id);
        const childCount = (await this.prisma.product.count({
          where: { categoryId: { in: childDescendantIds }, deletedAt: null },
        })) ?? (c._count as any)?.products ?? 0;
        return {
          id: c.id,
          name: c.name,
          slug: c.slug,
          imageUrl: c.imageUrl,
          isActive: c.isActive,
          order: c.order,
          productsCount: childCount,
        };
      }),
    );

    return {
      success: true,
      data: {
        id: category.id,
        name: category.name,
        slug: category.slug,
        imageUrl: category.imageUrl,
        parentId: category.parentId,
        parent: category.parent,
        isActive: category.isActive,
        order: category.order,
        productsCount: aggregatedProductsCount,
        subcategoriesCount: category._count.children,
        children: childrenFormatted,
        createdAt: category.createdAt,
        updatedAt: category.updatedAt,
      },
    };
  }

  /**
   * POST /api/v1/admin/categories
   * Create category or subcategory
   */
  async createCategory(dto: CreateCategoryDto) {
    if (dto.parentId) {
      const parent = await this.prisma.category.findFirst({
        where: { id: dto.parentId, deletedAt: null },
      });
      if (!parent) {
        throw new BadRequestException(
          'Invalid parentId: Parent category not found',
        );
      }
    }

    const slug = await this.ensureUniqueSlug(dto.slug || dto.name);

    let finalImageUrl =
      dto.imageUrl && dto.imageUrl.trim() !== '' ? dto.imageUrl.trim() : null;
    if (finalImageUrl) {
      finalImageUrl =
        (await this.uploadService.relocateToNamespace(
          finalImageUrl,
          'categories',
        )) || finalImageUrl;
    }

    const category = await this.prisma.category.create({
      data: {
        name: dto.name,
        slug,
        imageUrl: finalImageUrl,
        parentId: dto.parentId || null,
        isActive: dto.isActive ?? true,
        order: dto.order ?? 0,
      },
      include: {
        parent: true,
      },
    });

    await this.invalidateCategoryCache();

    return {
      success: true,
      message: dto.parentId
        ? 'Subcategory created successfully'
        : 'Category created successfully',
      data: category,
    };
  }

  /**
   * PATCH /api/v1/admin/categories/:id
   * Edit category details (with circular hierarchy prevention)
   */
  async updateCategory(id: string, dto: UpdateCategoryDto) {
    const existing = await this.prisma.category.findFirst({
      where: { id, deletedAt: null },
    });

    if (!existing) {
      throw new NotFoundException('Category not found');
    }

    if (dto.parentId !== undefined && dto.parentId !== null) {
      if (dto.parentId === id) {
        throw new BadRequestException('A category cannot be its own parent');
      }

      const parent = await this.prisma.category.findFirst({
        where: { id: dto.parentId, deletedAt: null },
      });
      if (!parent) {
        throw new BadRequestException(
          'Invalid parentId: Parent category not found',
        );
      }

      // Prevent circular hierarchy (parent cannot be a descendant of this category)
      let currentParentId: string | null = parent.parentId;
      while (currentParentId) {
        if (currentParentId === id) {
          throw new BadRequestException(
            'Cannot set parentId: creates a circular category hierarchy',
          );
        }
        const ancestor = await this.prisma.category.findUnique({
          where: { id: currentParentId },
          select: { parentId: true },
        });
        currentParentId = ancestor?.parentId || null;
      }
    }

    let slug = existing.slug;
    if (dto.slug || (dto.name && dto.name !== existing.name && !dto.slug)) {
      slug = await this.ensureUniqueSlug(dto.slug || dto.name!, id);
    }

    // Determine image changes and normalize empty strings to null
    const isImageSpecified = dto.imageUrl !== undefined;
    let normalizedImageUrl = isImageSpecified
      ? typeof dto.imageUrl === 'string' && dto.imageUrl.trim() === ''
        ? null
        : dto.imageUrl
      : undefined;

    if (normalizedImageUrl) {
      normalizedImageUrl =
        (await this.uploadService.relocateToNamespace(
          normalizedImageUrl,
          'categories',
        )) || normalizedImageUrl;
    }

    const isImageChanged =
      isImageSpecified && normalizedImageUrl !== (existing.imageUrl ?? null);

    const updated = await this.prisma.category.update({
      where: { id },
      data: {
        ...(dto.name !== undefined && { name: dto.name }),
        ...(slug !== existing.slug && { slug }),
        ...(isImageSpecified && { imageUrl: normalizedImageUrl }),
        ...(dto.parentId !== undefined && { parentId: dto.parentId }),
        ...(dto.isActive !== undefined && { isActive: dto.isActive }),
        ...(dto.order !== undefined && { order: dto.order }),
      },
      include: {
        parent: true,
      },
    });

    // Safely delete old physical image if it was replaced or removed
    if (isImageChanged && existing.imageUrl) {
      try {
        await this.uploadService.deleteFileByUrl(existing.imageUrl);
      } catch (err: any) {
        this.logger.warn(
          `Failed to cleanup old category image "${existing.imageUrl}" for category "${id}": ${err?.message || err}`,
        );
      }
    }

    await this.invalidateCategoryCache(id);

    return {
      success: true,
      message: 'Category updated successfully',
      data: updated,
    };
  }

  /**
   * DELETE /api/v1/admin/categories/:id
   * Safe deletion with product dependency validation
   */
  async deleteCategory(id: string, permanent: boolean = false) {
    const category = await this.prisma.category.findFirst({
      where: { id },
    });

    if (!category || (!permanent && Boolean(category.deletedAt))) {
      throw new NotFoundException('Category not found');
    }

    // 1. Get root category ID and all descendant subcategory IDs
    const categoryIdsToDelete = await this.getDescendantCategoryIds(
      id,
      permanent,
    );

    // 2. Cascade soft-delete or delete any products associated with this category or its subcategories
    if (permanent) {
      await this.prisma.product.deleteMany({
        where: {
          categoryId: { in: categoryIdsToDelete },
        },
      });
    } else {
      await this.prisma.product.updateMany({
        where: {
          categoryId: { in: categoryIdsToDelete },
          deletedAt: null,
        },
        data: {
          deletedAt: new Date(),
        },
      });
    }

    // 3. Find images of all categories being deleted for cleanup
    const categoriesWithImages = await this.prisma.category.findMany({
      where: {
        id: { in: categoryIdsToDelete },
        imageUrl: { not: null },
      },
      select: { imageUrl: true },
    });

    // 4. Delete or soft-delete categories (parent + all subcategories)
    if (permanent) {
      // First disconnect parent-child relations to prevent self-referencing foreign key errors
      await this.prisma.category.updateMany({
        where: { id: { in: categoryIdsToDelete } },
        data: { parentId: null },
      });

      await this.prisma.category.deleteMany({
        where: { id: { in: categoryIdsToDelete } },
      });
    } else {
      await this.prisma.category.updateMany({
        where: { id: { in: categoryIdsToDelete } },
        data: { deletedAt: new Date() },
      });
    }

    // 5. Clean up associated images from storage
    for (const cat of categoriesWithImages) {
      if (cat.imageUrl) {
        try {
          await this.uploadService.deleteFileByUrl(cat.imageUrl);
        } catch (err: any) {
          this.logger.warn(
            `Failed to cleanup category image "${cat.imageUrl}": ${err?.message || err}`,
          );
        }
      }
    }

    await this.invalidateCategoryCache(id);

    return {
      success: true,
      message: permanent
        ? 'Category permanently deleted'
        : 'Category soft-deleted successfully',
    };
  }

  /**
   * PATCH /api/v1/admin/categories/:id/status
   * Toggle or set active status
   */
  async updateStatus(id: string, dto: UpdateCategoryStatusDto) {
    const existing = await this.prisma.category.findFirst({
      where: { id, deletedAt: null },
    });

    if (!existing) {
      throw new NotFoundException('Category not found');
    }

    const updated = await this.prisma.category.update({
      where: { id },
      data: { isActive: dto.isActive },
      select: {
        id: true,
        name: true,
        slug: true,
        isActive: true,
        updatedAt: true,
      },
    });

    await this.invalidateCategoryCache(id);

    return {
      success: true,
      message: `Category ${dto.isActive ? 'activated' : 'deactivated'} successfully`,
      data: updated,
    };
  }

  /**
   * PATCH /api/v1/admin/categories/reorder
   * Bulk update sort order across categories
   */
  async reorderCategories(dto: ReorderCategoriesDto) {
    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException('items array cannot be empty');
    }

    await this.prisma.$transaction(async (tx) => {
      for (const item of dto.items) {
        await tx.category.update({
          where: { id: item.id },
          data: { order: item.order },
        });
      }
    });

    await this.invalidateCategoryCache();

    return {
      success: true,
      message: 'Categories reordered successfully',
      data: {
        updatedCount: dto.items.length,
      },
    };
  }
}
