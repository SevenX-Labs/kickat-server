import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { sanitizeProductForCustomer } from "../../common/utils/pricing.util";
import { WishlistQueryDto } from "./dto/wishlist-query.dto";
import { AddToWishlistDto } from "./dto/add-to-wishlist.dto";

@Injectable()
export class WishlistService {
  constructor(private readonly prisma: PrismaService) {}

  private async isCustomerVip(userId: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { isVip: true },
    });
    return Boolean(user?.isVip);
  }

  /** Removes VIP prices from a wishlist entry unless the customer is a VIP. */
  private toCustomerEntry(entry: any, isVip: boolean) {
    if (isVip) return entry;
    return {
      ...entry,
      product: sanitizeProductForCustomer(entry.product, false),
      variant: entry.variant
        ? sanitizeProductForCustomer(entry.variant, false)
        : null,
    };
  }

  /**
   * GET /wishlist
   */
  async getWishlist(userId: string, query: WishlistQueryDto) {
    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;

    const [isVip, items, total] = await Promise.all([
      this.isCustomerVip(userId),
      this.prisma.wishlistItem.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
        include: {
          product: {
            include: {
              category: { select: { id: true, name: true, slug: true } },
            },
          },
          variant: true,
        },
      }),
      this.prisma.wishlistItem.count({ where: { userId } }),
    ]);

    return {
      success: true,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      items: items.map((entry) => this.toCustomerEntry(entry, isVip)),
    };
  }

  /**
   * POST /wishlist
   */
  async addToWishlist(userId: string, dto: AddToWishlistDto) {
    const product = await this.prisma.product.findFirst({
      where: { id: dto.productId, deletedAt: null, status: "ACTIVE" },
    });

    if (!product) {
      throw new NotFoundException("Product not found");
    }

    if (product.type === "SIMPLE") {
      if (dto.variantId) {
        throw new BadRequestException("variantId must not be provided for SIMPLE products");
      }
    } else if (product.type === "VARIABLE") {
      if (!dto.variantId) {
        throw new BadRequestException("variantId is required for VARIABLE products");
      }
      const variant = await this.prisma.productVariant.findFirst({
        where: { id: dto.variantId, productId: dto.productId },
      });
      if (!variant) {
        throw new BadRequestException("Product variant not found or does not belong to this product");
      }
    }

    const existing = await this.prisma.wishlistItem.findFirst({
      where: {
        userId,
        productId: dto.productId,
        variantId: dto.variantId ? dto.variantId : null,
      },
    });

    if (existing) {
      throw new ConflictException("Product variant is already in wishlist");
    }

    const item = await this.prisma.wishlistItem.create({
      data: {
        userId,
        productId: dto.productId,
        variantId: dto.variantId || null,
      },
      include: {
        product: true,
        variant: true,
      },
    });

    const isVip = await this.isCustomerVip(userId);
    return {
      success: true,
      message: "Product added to wishlist",
      item: this.toCustomerEntry(item, isVip),
    };
  }

  /**
   * DELETE /wishlist/:productId
   */
  async removeFromWishlist(userId: string, productId: string, variantId?: string) {
    const existing = await this.prisma.wishlistItem.findFirst({
      where: {
        userId,
        productId,
        variantId: variantId ? variantId : null,
      },
    });

    if (!existing) {
      throw new NotFoundException("Product variant not in wishlist");
    }

    await this.prisma.wishlistItem.delete({
      where: { id: existing.id },
    });

    return {
      success: true,
      message: "Product removed from wishlist",
    };
  }

  /**
   * POST /wishlist/:productId/move-to-cart
   */
  async moveToCart(userId: string, productId: string, quantity: number = 1, variantId?: string) {
    const wishlistItem = await this.prisma.wishlistItem.findFirst({
      where: {
        userId,
        productId,
        variantId: variantId ? variantId : null,
      },
      include: { product: true, variant: true },
    });

    if (!wishlistItem) {
      throw new NotFoundException("Product variant not in wishlist");
    }

    const availableStock = wishlistItem.variant
      ? wishlistItem.variant.stock
      : wishlistItem.product.stock;

    if (availableStock < quantity) {
      throw new ConflictException("Product is out of stock");
    }

    // Add or update cart item
    const existingCartItem = await this.prisma.cartItem.findFirst({
      where: {
        userId,
        productId,
        variantId: wishlistItem.variantId,
      },
    });

    if (existingCartItem) {
      await this.prisma.cartItem.update({
        where: { id: existingCartItem.id },
        data: { quantity: existingCartItem.quantity + quantity },
      });
    } else {
      await this.prisma.cartItem.create({
        data: {
          userId,
          productId,
          variantId: wishlistItem.variantId,
          quantity,
        },
      });
    }

    // Remove from wishlist
    await this.prisma.wishlistItem.delete({
      where: { id: wishlistItem.id },
    });

    return {
      success: true,
      message: "Product moved to cart successfully",
    };
  }
}
