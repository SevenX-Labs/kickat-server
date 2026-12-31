import { InvoicePdfService } from "../../orders/invoice-pdf.service";
import { NotificationsService } from "../../notifications/notifications.service";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { ShippingService } from '../shipping/shipping.service';
import { OrderTrackingEventsService } from '../shipping/order-tracking-events.service';
import { PaymentsService } from '../../payments/payments.service';
import {
  isCancellationBlockingFulfillment,
  restoreOrderStockOnce,
} from '../../orders/order-cancellation.util';
import { executeOrderCancellation } from '../../orders/order-cancellation-flow.util';
import { KickCoinsService } from '../../kickcoins/kickcoins.service';
import { CouponsService } from '../../coupons/coupons.service';
import { coinsToPaise, rupeesToPaise } from '../../kickcoins/kickcoins-rules.util';
import {
  AdminCancelOrderDto,
  AdminOrderSortEnum,
  AdminOrdersQueryDto,
  AdminRefundOrderDto,
  ConfirmCodRefundDto,
  ProcessReturnQcDto,
  UpdateOrderStatusDto,
} from './dto/admin-order.dto';
import { OrderStatusEnum, PaymentMethodEnum, PaymentStatusEnum } from '@prisma/client';

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
    private readonly invoicePdfService: InvoicePdfService,
    private readonly settingsService: SettingsService,
    @Optional() private readonly shippingService?: ShippingService,
    @Optional() private readonly paymentsService?: PaymentsService,
    @Optional() private readonly trackingEventsService?: OrderTrackingEventsService,
    @Optional() private readonly kickCoinsService?: KickCoinsService,
    @Optional() private readonly couponsService?: CouponsService,
  ) {}

  /**
   * Helper to find order by UUID or orderNumber
   */
  private async enrichItemsWithProductData(items: any[]): Promise<any[]> {
    if (!items || items.length === 0) return items;

    const productIds = Array.from(new Set(items.map((i) => i.productId).filter(Boolean)));
    const variantIds = Array.from(new Set(items.map((i) => i.variantId).filter(Boolean))) as string[];

    const products: any[] =
      productIds.length > 0
        ? await this.prisma.product.findMany({
            where: { id: { in: productIds } },
            select: { id: true, slug: true, imageUrl: true, images: true, name: true, brand: true, petSpecies: true },
          })
        : [];

    const variants: any[] =
      variantIds.length > 0
        ? await this.prisma.productVariant.findMany({
            where: { id: { in: variantIds } },
            select: { id: true, imageUrl: true, images: true, name: true },
          })
        : [];

    const productMap = new Map<string, any>();
    for (const p of products) {
      productMap.set(p.id, p);
    }

    const variantMap = new Map<string, any>();
    for (const v of variants) {
      variantMap.set(v.id, v);
    }

    return items.map((item) => {
      const prod = productMap.get(item.productId);
      const variant = item.variantId ? variantMap.get(item.variantId) : null;
      const imageUrl =
        variant?.imageUrl ||
        (Array.isArray(variant?.images) && variant.images.length > 0 ? variant.images[0] : null) ||
        prod?.imageUrl ||
        (Array.isArray(prod?.images) && prod.images.length > 0 ? prod.images[0] : null) ||
        null;
      const productSlug = prod?.slug || null;
      const brand = prod?.brand || 'KickAt Official';

      return {
        ...item,
        imageUrl,
        image: imageUrl,
        productSlug,
        brand,
      };
    });
  }

  private async findOrderByIdOrNumber(idOrNumber: string) {
    const isUuid = UUID_V4_REGEX.test(idOrNumber);

    const order = await this.prisma.order.findFirst({
      where: isUuid ? { id: idOrNumber } : { orderNumber: idOrNumber },
      include: {
        user: {
          select: { id: true, name: true, email: true, phone: true },
        },
        address: true,
        items: true,
        payments: {
          orderBy: { createdAt: 'desc' },
        },
        returns: {
          include: { items: true },
        },
        refundAudits: {
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!order) {
      throw new NotFoundException('Order not found');
    }

    if (order.items && order.items.length > 0) {
      order.items = await this.enrichItemsWithProductData(order.items);
    }

    return order;
  }

  /**
   * GET /api/v1/admin/orders
   * Filter, search, sort, and paginate orders with KPI summary counters
   */
  async getOrders(query: AdminOrdersQueryDto = {}) {
    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;

    const where: any = {};

    if (query.status) {
      where.orderStatus = query.status;
    }

    if (query.paymentStatus) {
      where.paymentStatus = query.paymentStatus;
    }

    if (query.customerId) {
      where.userId = query.customerId;
    }

    if (query.dateFrom || query.dateTo) {
      where.createdAt = {
        ...(query.dateFrom && { gte: new Date(query.dateFrom) }),
        ...(query.dateTo && { lte: new Date(query.dateTo) }),
      };
    }

    if (query.orderId) {
      const isUuid = UUID_V4_REGEX.test(query.orderId);
      if (isUuid) {
        where.id = query.orderId;
      } else {
        where.orderNumber = { contains: query.orderId.trim(), mode: 'insensitive' };
      }
    }

    if (query.cancellationFilter === 'in_progress') {
      where.cancellationState = {
        in: ['PENDING_COURIER_CANCEL', 'CANCELLATION_STARTED'],
      };
    } else if (query.cancellationFilter === 'failed') {
      where.OR = [
        { courierCancelStatus: { in: ['FAILED', 'MANUAL_REQUIRED'] } },
        {
          AND: [
            { paymentStatus: PaymentStatusEnum.COMPLETED },
            { refundAudits: { some: { status: 'FAILED' } } },
          ],
        },
      ];
    } else if (query.cancellationFilter === 'attention') {
      where.OR = [
        {
          cancellationState: {
            in: ['PENDING_COURIER_CANCEL', 'CANCELLATION_STARTED'],
          },
        },
        { courierCancelStatus: { in: ['FAILED', 'MANUAL_REQUIRED'] } },
        {
          AND: [
            { paymentStatus: PaymentStatusEnum.COMPLETED },
            { refundAudits: { some: { status: 'FAILED' } } },
          ],
        },
      ];
    }

    if (query.search && query.search.trim()) {
      const s = query.search.trim();
      const searchCond = [
        { orderNumber: { contains: s, mode: 'insensitive' } },
        { trackingNumber: { contains: s, mode: 'insensitive' } },
        { user: { name: { contains: s, mode: 'insensitive' } } },
        { user: { email: { contains: s, mode: 'insensitive' } } },
        { user: { phone: { contains: s, mode: 'insensitive' } } },
        { items: { some: { productName: { contains: s, mode: 'insensitive' } } } },
      ];
      if (where.OR) {
        where.AND = [{ OR: where.OR }, { OR: searchCond }];
        delete where.OR;
      } else {
        where.OR = searchCond;
      }
    }

    let orderBy: any = { createdAt: 'desc' };
    switch (query.sort) {
      case AdminOrderSortEnum.CREATED_AT_ASC:
        orderBy = { createdAt: 'asc' };
        break;
      case AdminOrderSortEnum.TOTAL_DESC:
        orderBy = { grandTotal: 'desc' };
        break;
      case AdminOrderSortEnum.TOTAL_ASC:
        orderBy = { grandTotal: 'asc' };
        break;
      case AdminOrderSortEnum.CREATED_AT_DESC:
      default:
        orderBy = { createdAt: 'desc' };
        break;
    }

    const [
      orders,
      total,
      revenueAgg,
      pendingCount,
      processingCount,
      packedCount,
      shippedCount,
      deliveredCount,
      cancelledCount,
      returnedCount,
      cancellationInProgressCount,
      cancellationFailedCount,
      refundFailedCount,
      cancellationAttentionCount,
    ] = await Promise.all([
      this.prisma.order.findMany({
        where,
        orderBy,
        skip,
        take: limit,
        include: {
          user: {
            select: { id: true, name: true, email: true, phone: true },
          },
          address: true,
          items: true,
          payments: {
            take: 1,
            orderBy: { createdAt: 'desc' },
          },
          returns: {
            select: { id: true, status: true },
          },
          refundAudits: {
            select: { status: true, failureReason: true, failedAt: true },
            orderBy: { createdAt: 'desc' },
            take: 3,
          },
        },
      }),
      this.prisma.order.count({ where }),
      this.prisma.order.aggregate({
        _sum: { grandTotal: true },
        where: { ...where, orderStatus: { not: OrderStatusEnum.CANCELLED } },
      }),
      this.prisma.order.count({ where: { ...where, orderStatus: OrderStatusEnum.PENDING } }),
      this.prisma.order.count({ where: { ...where, orderStatus: OrderStatusEnum.PROCESSING } }),
      this.prisma.order.count({ where: { ...where, orderStatus: OrderStatusEnum.PACKED } }),
      this.prisma.order.count({ where: { ...where, orderStatus: OrderStatusEnum.SHIPPED } }),
      this.prisma.order.count({ where: { ...where, orderStatus: OrderStatusEnum.DELIVERED } }),
      this.prisma.order.count({ where: { ...where, orderStatus: OrderStatusEnum.CANCELLED } }),
      this.prisma.order.count({
        where: {
          ...where,
          orderStatus: { in: [OrderStatusEnum.RETURNED, OrderStatusEnum.RETURN_INITIATED] },
        },
      }),
      this.prisma.order.count({
        where: {
          cancellationState: { in: ['PENDING_COURIER_CANCEL', 'CANCELLATION_STARTED'] },
        },
      }),
      this.prisma.order.count({
        where: {
          courierCancelStatus: { in: ['FAILED', 'MANUAL_REQUIRED'] },
        },
      }),
      this.prisma.order.count({
        where: {
          paymentStatus: PaymentStatusEnum.COMPLETED,
          refundAudits: { some: { status: 'FAILED' } },
        },
      }),
      // Distinct orders needing attention: counts each order once even when it
      // matches more than one of the conditions below (mirrors the 'attention' filter).
      this.prisma.order.count({
        where: {
          OR: [
            {
              cancellationState: {
                in: ['PENDING_COURIER_CANCEL', 'CANCELLATION_STARTED'],
              },
            },
            { courierCancelStatus: { in: ['FAILED', 'MANUAL_REQUIRED'] } },
            {
              AND: [
                { paymentStatus: PaymentStatusEnum.COMPLETED },
                { refundAudits: { some: { status: 'FAILED' } } },
              ],
            },
          ],
        },
      }),
    ]);

    const formattedOrders = orders.map((order) => {
      const itemsCount = order.items.reduce((sum, i) => sum + i.quantity, 0);
      const itemsSummary = order.items
        .map((i) => `${i.productName}${i.variantName ? ` (${i.variantName})` : ''} x${i.quantity}`)
        .join(', ');
      const hasFailedRefund =
        order.paymentStatus === PaymentStatusEnum.COMPLETED &&
        Array.isArray((order as any).refundAudits) &&
        (order as any).refundAudits.some((r: any) => r.status === 'FAILED');

      return {
        id: order.id,
        orderNumber: order.orderNumber,
        customer: {
          id: order.user?.id || order.userId,
          name: order.user?.name || 'Customer',
          email: order.user?.email || null,
          phone: order.user?.phone || null,
        },
        shippingAddress: order.address,
        orderStatus: order.orderStatus,
        paymentStatus: order.paymentStatus,
        paymentMethod: order.paymentMethod,
        subtotal: order.subtotal,
        couponCode: (order as any).couponCode ?? null,
        couponDiscount: ((order as any).couponDiscountPaise ?? 0) / 100,
        discount: ((order as any).couponDiscountPaise ?? 0) / 100,
        deliveryFee: order.deliveryFee,
        grandTotal: order.grandTotal,
        itemsCount,
        itemsSummary,
        items: order.items,
        trackingNumber: order.trackingNumber,
        courierPartner: order.courierPartner,
        estimatedDelivery: order.estimatedDelivery,
        cancellationState: (order as any).cancellationState ?? null,
        cancellationRequestedAt: (order as any).cancellationRequestedAt ?? null,
        courierCancelStatus: (order as any).courierCancelStatus ?? null,
        courierCancelAttempts: (order as any).courierCancelAttempts ?? 0,
        courierCancelError: (order as any).courierCancelError ?? null,
        hasFailedRefund,
        hasReturns: order.returns.length > 0,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
      };
    });

    const totalPages = Math.ceil(total / limit);

    return {
      success: true,
      data: {
        orders: formattedOrders,
        pagination: {
          total,
          page,
          limit,
          totalPages,
          hasNextPage: page < totalPages,
          hasPrevPage: page > 1,
        },
        summary: {
          totalOrders: total,
          totalRevenue: Number((revenueAgg._sum.grandTotal ?? 0).toFixed(2)),
          pendingCount,
          processingCount,
          packedCount,
          shippedCount,
          deliveredCount,
          cancelledCount,
          returnedCount,
          cancellationInProgressCount,
          cancellationFailedCount,
          refundFailedCount,
          cancellationAttentionCount,
        },
      },
    };
  }

  /**
   * GET /api/v1/admin/orders/:id
   * Complete detailed view of an order
   */
  async getOrderById(id: string) {
    const order = await this.findOrderByIdOrNumber(id);

    const itemsCount = order.items.reduce((sum, i) => sum + i.quantity, 0);

    const productIds = Array.from(new Set(order.items.map((i) => i.productId)));
    const products = (productIds.length > 0 && typeof this.prisma.product?.findMany === 'function') ? await this.prisma.product.findMany({
      where: { id: { in: productIds } },
      select: {
        id: true,
        shippingWeightKg: true,
        shippingLengthCm: true,
        shippingBreadthCm: true,
        shippingHeightCm: true,
        imageUrl: true,
        variants: {
          select: {
            id: true,
            shippingWeightKg: true,
            shippingLengthCm: true,
            shippingBreadthCm: true,
            shippingHeightCm: true,
            imageUrl: true,
          },
        },
      },
    }) : [];

    const productMap = new Map((products || []).map((p: any) => [p.id, p]));

    let totalWeightKg = 0;
    let maxLengthCm = 0;
    let maxBreadthCm = 0;
    let totalHeightCm = 0;

    const enrichedItems = order.items.map((item) => {
      const prod = productMap.get(item.productId);
      const variant = item.variantId && prod?.variants ? prod.variants.find((v: any) => v.id === item.variantId) : null;

      const weightKg = (typeof variant?.shippingWeightKg === "number" && variant.shippingWeightKg > 0)
        ? variant.shippingWeightKg
        : (typeof prod?.shippingWeightKg === "number" && prod.shippingWeightKg > 0)
          ? prod.shippingWeightKg
          : null;

      const lengthCm = (typeof variant?.shippingLengthCm === "number" && variant.shippingLengthCm > 0)
        ? variant.shippingLengthCm
        : (typeof prod?.shippingLengthCm === "number" && prod.shippingLengthCm > 0)
          ? prod.shippingLengthCm
          : null;

      const breadthCm = (typeof variant?.shippingBreadthCm === "number" && variant.shippingBreadthCm > 0)
        ? variant.shippingBreadthCm
        : (typeof prod?.shippingBreadthCm === "number" && prod.shippingBreadthCm > 0)
          ? prod.shippingBreadthCm
          : null;

      const heightCm = (typeof variant?.shippingHeightCm === "number" && variant.shippingHeightCm > 0)
        ? variant.shippingHeightCm
        : (typeof prod?.shippingHeightCm === "number" && prod.shippingHeightCm > 0)
          ? prod.shippingHeightCm
          : null;

      const productImage = variant?.imageUrl || prod?.imageUrl || null;

      if (weightKg) totalWeightKg += weightKg * (item.quantity || 1);
      if (lengthCm && lengthCm > maxLengthCm) maxLengthCm = lengthCm;
      if (breadthCm && breadthCm > maxBreadthCm) maxBreadthCm = breadthCm;
      if (heightCm) totalHeightCm += heightCm * (item.quantity || 1);

      return {
        ...item,
        productImage: (item as any).productImage || productImage,
        shippingWeightKg: weightKg,
        shippingLengthCm: lengthCm,
        shippingBreadthCm: breadthCm,
        shippingHeightCm: heightCm,
      };
    });

    const packageDetails = {
      totalWeightKg: totalWeightKg > 0 ? Number(totalWeightKg.toFixed(2)) : null,
      lengthCm: maxLengthCm > 0 ? maxLengthCm : null,
      breadthCm: maxBreadthCm > 0 ? maxBreadthCm : null,
      heightCm: totalHeightCm > 0 ? totalHeightCm : null,
    };

    const hasFailedRefund =
      order.paymentStatus === PaymentStatusEnum.COMPLETED &&
      Array.isArray(order.refundAudits) &&
      order.refundAudits.some((r: any) => r.status === 'FAILED');
    const canRetryCancellation =
      ['PENDING_COURIER_CANCEL', 'CANCELLATION_STARTED'].includes(
        String((order as any).cancellationState || ''),
      ) &&
      ['FAILED', 'MANUAL_REQUIRED', 'PENDING'].includes(
        String((order as any).courierCancelStatus || ''),
      );

    return {
      success: true,
      data: {
        ...order,
        items: enrichedItems,
        couponCode: (order as any).couponCode ?? null,
        couponDiscount: ((order as any).couponDiscountPaise ?? 0) / 100,
        discount: ((order as any).couponDiscountPaise ?? 0) / 100,
        coinsUsed: (order as any).coinsUsed ?? 0,
        coinDiscount: ((order as any).coinDiscountPaise ?? 0) / 100,
        itemsCount,
        packageDetails,
        hasFailedRefund,
        canRetryCancellation,
        canRetryRefund: hasFailedRefund && order.paymentMethod !== PaymentMethodEnum.COD,
      },
    };
  }

  /**
   * PATCH /api/v1/admin/orders/:id/status
   * Advance or update order lifecycle status
   */
  async updateOrderStatus(id: string, dto: UpdateOrderStatusDto, adminId?: string) {
    const order = await this.findOrderByIdOrNumber(id);
    const oldStatus = order.orderStatus;

    // Changing status to CANCELLED by hand MUST follow the exact same cancel flow
    // (block after DELIVERED, cancel courier first, defer refund/stock on SHIPPED/OFD, etc.).
    if (dto.status === OrderStatusEnum.CANCELLED) {
      return this.cancelOrder(
        id,
        {
          reason: dto.notes?.trim() || 'Cancelled by admin (status update)',
          restockItems: true,
        },
        adminId,
      );
    }

    // Never allow packing or reverting an order that is cancelled or cancelling.
    if (
      isCancellationBlockingFulfillment(order) &&
      (
        [
          OrderStatusEnum.PENDING,
          OrderStatusEnum.PLACED,
          OrderStatusEnum.PROCESSING,
          OrderStatusEnum.PACKED,
        ] as OrderStatusEnum[]
      ).includes(dto.status)
    ) {
      throw new BadRequestException(
        'Cannot pack or revert a cancelled order or an order with cancellation in progress.',
      );
    }

    let targetPaymentStatus: PaymentStatusEnum | undefined = dto.paymentStatus;
    if (
      !targetPaymentStatus &&
      dto.status === OrderStatusEnum.DELIVERED &&
      order.paymentMethod === PaymentMethodEnum.COD &&
      order.paymentStatus === PaymentStatusEnum.PENDING
    ) {
      targetPaymentStatus = PaymentStatusEnum.COMPLETED;
    }

    const updated = await this.prisma.order.update({
      where: { id: order.id },
      data: {
        orderStatus: dto.status,
        ...(targetPaymentStatus !== undefined && { paymentStatus: targetPaymentStatus }),
        ...(dto.trackingNumber !== undefined && { trackingNumber: dto.trackingNumber }),
        ...(dto.courierPartner !== undefined && { courierPartner: dto.courierPartner }),
        ...(dto.estimatedDelivery !== undefined && {
          estimatedDelivery: new Date(dto.estimatedDelivery),
        }),
      },
      include: {
        user: { select: { id: true, name: true, email: true } },
      },
    });

    if (targetPaymentStatus === PaymentStatusEnum.COMPLETED) {
      await this.prisma.payment.updateMany({
        where: { orderId: order.id, status: PaymentStatusEnum.PENDING },
        data: { status: PaymentStatusEnum.COMPLETED },
      });
    } else if (targetPaymentStatus === PaymentStatusEnum.FAILED) {
      await this.prisma.payment.updateMany({
        where: { orderId: order.id, status: PaymentStatusEnum.PENDING },
        data: { status: PaymentStatusEnum.FAILED },
      });
    } else if (targetPaymentStatus === PaymentStatusEnum.REFUNDED) {
      await this.prisma.payment.updateMany({
        where: { orderId: order.id },
        data: { status: PaymentStatusEnum.REFUNDED },
      });
    }

    this.notificationsService.notifyOrderStatusChange({
      orderId: updated.id,
      orderNumber: updated.orderNumber,
      userId: updated.userId,
      oldStatus,
      newStatus: updated.orderStatus,
      trackingNumber: updated.trackingNumber,
      courierPartner: updated.courierPartner,
      estimatedDelivery: updated.estimatedDelivery,
    });

    return {
      success: true,
      message: `Order status updated to ${dto.status}`,
      data: updated,
    };
  }

  /**
   * POST /api/v1/admin/orders/:id/cancel
   * Cancel order and automatically restock product inventory
   */
  async cancelOrder(id: string, dto: AdminCancelOrderDto, adminId?: string) {
    const order = await this.findOrderByIdOrNumber(id);

    const result = await executeOrderCancellation(
      {
        prisma: this.prisma,
        logger: this.logger,
        shippingService: this.shippingService,
        paymentsService: this.paymentsService,
        notificationsService: this.notificationsService,
        trackingEventsService: this.trackingEventsService,
        kickCoinsService: this.kickCoinsService,
        couponsService: this.couponsService,
      },
      {
        order,
        actor: 'ADMIN',
        adminId,
        reasonLabel: dto.reason,
        reasonOther: dto.reasonOther || null,
        restockItems: dto.restockItems !== false,
      },
    );

    const refundStatusMap: Record<string, string> = {
      NOT_REQUIRED: 'NOT_REQUIRED',
      DEFERRED_UNTIL_RTO: 'DEFERRED_UNTIL_RTO',
      ALREADY_REFUNDED: 'ALREADY_REFUNDED',
      INITIATED: 'INITIATED',
      FAILED: 'FAILED',
      UNAVAILABLE: 'UNAVAILABLE',
    };

    const warnings: string[] = [];
    if (result.shipmentCancellation.attempted && !result.shipmentCancellation.success) {
      warnings.push(
        result.shipmentCancellation.outcome === 'MANUAL_REQUIRED'
          ? 'the courier requires manual recall in their portal'
          : 'the courier cancellation failed and will be retried safely',
      );
    }
    if (result.refund.required && !result.refund.deferredUntilRto && result.refund.status === 'FAILED') {
      warnings.push('the refund could not be initiated automatically (press Refund to retry)');
    }

    return {
      success: result.success,
      message:
        warnings.length > 0 && !result.pending && !result.cancellationStarted
          ? `Order cancelled, but ${warnings.join(' and ')}.`
          : result.message,
      pending: result.pending ?? false,
      cancellationStarted: result.cancellationStarted ?? false,
      cancellationState: result.cancellationState,
      data: result.data ?? {
        ...order,
        orderStatus: result.status,
        cancellationState: result.cancellationState,
      },
      shipmentCancellation: {
        attempted: result.shipmentCancellation.attempted,
        success: result.shipmentCancellation.success,
        outcome: result.shipmentCancellation.outcome,
        message: result.shipmentCancellation.message,
      },
      refund: {
        attempted: result.refund.required && !result.refund.deferredUntilRto,
        success:
          !result.refund.required ||
          Boolean(result.refund.deferredUntilRto) ||
          result.refund.initiated ||
          result.refund.status === 'ALREADY_REFUNDED',
        deferredUntilRto: Boolean(result.refund.deferredUntilRto),
        status: refundStatusMap[result.refund.status] || 'FAILED',
        amount: result.refund.amount,
        reason: result.refund.message,
        providerRefundId: result.refund.providerRefundId ?? null,
      },
    };
  }

  /**
   * POST /api/v1/admin/orders/:id/retry-cancellation
   * Safely retries a failed/pending courier cancellation or RTO recall.
   */
  async retryCancellation(id: string, adminId?: string) {
    const order = await this.findOrderByIdOrNumber(id);
    if (
      !['PENDING_COURIER_CANCEL', 'CANCELLATION_STARTED'].includes(
        String((order as any).cancellationState || ''),
      )
    ) {
      throw new BadRequestException(
        'This order does not have a cancellation in progress to retry.',
      );
    }

    const result = await executeOrderCancellation(
      {
        prisma: this.prisma,
        logger: this.logger,
        shippingService: this.shippingService,
        paymentsService: this.paymentsService,
        notificationsService: this.notificationsService,
        trackingEventsService: this.trackingEventsService,
        kickCoinsService: this.kickCoinsService,
        couponsService: this.couponsService,
      },
      {
        order,
        actor: 'ADMIN',
        adminId,
        reasonLabel: order.cancelReason || 'Cancellation requested',
        reasonCode: order.cancelReasonCode,
        reasonOther: order.cancelReasonOther,
        restockItems: (order as any).cancellationRestock !== false,
        isRetry: true,
      },
    );

    return {
      success: result.success,
      message: result.message,
      pending: result.pending ?? false,
      cancellationStarted: result.cancellationStarted ?? false,
      cancellationState: result.cancellationState,
      shipmentCancellation: result.shipmentCancellation,
      refund: result.refund,
      data: result.data,
    };
  }

  /**
   * POST /api/v1/admin/orders/:id/refund
   * Process full or partial refund
   */

  /**
   * POST /api/v1/admin/orders/:id/confirm-cod-refund
   * Manually confirm COD refund as completed after physical return receipt (RETURN_RECEIVED)
   */

  /**
   * POST /api/v1/admin/orders/returns/:returnId/confirm-received
   * Confirm physical receipt of returned goods at warehouse
   */
  async confirmReturnReceived(returnId: string) {
    const returnRecord = await this.prisma.orderReturn.findUnique({
      where: { id: returnId },
      include: {
        order: { include: { items: true } },
        items: { include: { orderItem: true } },
      },
    });

    if (!returnRecord) {
      throw new NotFoundException("Return record not found");
    }

    if (returnRecord.status === "RETURN_RECEIVED") {
      return {
        success: true,
        message: "Return is already marked as received",
        return: returnRecord,
      };
    }

    const updated = await this.prisma.orderReturn.update({
      where: { id: returnId },
      data: {
        status: "RETURN_RECEIVED",
        qcStatus: "PENDING",
      },
    });

    this.notificationsService.notifyReturnStatus({
      orderId: returnRecord.order.id,
      orderNumber: returnRecord.order.orderNumber,
      userId: returnRecord.order.userId,
      status: "RETURN_RECEIVED",
    });

    this.logger.log(
      `Return ${returnId} received at warehouse. QC pending.`,
    );

    return {
      success: true,
      message: "Return received at warehouse. Quality check pending.",
      return: updated,
    };
  }

  async processReturnQc(returnId: string, dto: ProcessReturnQcDto, adminId?: string) {
    const returnRecord = await this.prisma.orderReturn.findUnique({
      where: { id: returnId },
      include: {
        order: { include: { items: true } },
        items: { include: { orderItem: true } },
      },
    });

    if (!returnRecord) {
      throw new NotFoundException("Return record not found");
    }

    if (returnRecord.qcStatus === "PASSED" || returnRecord.qcStatus === "FAILED") {
      throw new ConflictException(
        `QC has already been completed with status: ${returnRecord.qcStatus}`,
      );
    }

    if (returnRecord.status !== "RETURN_RECEIVED") {
      throw new BadRequestException(
        "QC can only be processed after return is received at warehouse (RETURN_RECEIVED)",
      );
    }

    const order = returnRecord.order;
    const now = new Date();

    if (dto.qcStatus === "PASSED") {
      const isCod = (order.paymentMethod as string) === "COD";

      // Compute exact returned items value (gross & net of stored per-item coupon discount).
      const orderItemsById = new Map<string, any>((order.items || []).map((oi: any) => [oi.id, oi]));
      let returnedItemsAmountPaise = 0;
      let returnedCouponDiscountPaise = 0;
      let returnedUnits = 0;
      const totalOrderUnits = (order.items || []).reduce((acc: number, oi: any) => acc + Number(oi.quantity || 0), 0);

      for (const ri of returnRecord.items || []) {
        const oi = ri.orderItem || orderItemsById.get(ri.orderItemId);
        if (!oi) continue;
        const maxQty = Number(oi.quantity || 0);
        const retQty = ri.quantity && ri.quantity > 0 ? Math.min(ri.quantity, maxQty) : maxQty;
        returnedUnits += retQty;
        const unitPaise = Math.round(Number(oi.price || 0) * 100);
        returnedItemsAmountPaise += unitPaise * retQty;
        const itemCouponPaise = Number(oi.couponDiscountPaise || 0);
        if (itemCouponPaise > 0 && maxQty > 0) {
          returnedCouponDiscountPaise +=
            retQty >= maxQty
              ? itemCouponPaise
              : Math.round((itemCouponPaise * retQty) / maxQty);
        }
      }

      const rawSubtotalPaise = rupeesToPaise(order.subtotal || 0);
      const orderCouponDiscountPaise = Number((order as any).couponDiscountPaise || 0);
      const netOrderProductPaise = Math.max(0, rawSubtotalPaise - orderCouponDiscountPaise);
      const returnedNetProductPaise = Math.max(0, returnedItemsAmountPaise - returnedCouponDiscountPaise);
      const orderAmountPaise =
        (order as any).coinOrderAmountPaise ?? netOrderProductPaise;
      const isFullReturn =
        totalOrderUnits === 0 ||
        returnedUnits >= totalOrderUnits ||
        (orderCouponDiscountPaise > 0
          ? returnedNetProductPaise >= netOrderProductPaise
          : returnedItemsAmountPaise >= orderAmountPaise);
      const remainingOrderAmountPaise = Math.max(
        0,
        orderCouponDiscountPaise > 0
          ? netOrderProductPaise - returnedNetProductPaise
          : orderAmountPaise - returnedItemsAmountPaise,
      );

      // Refund only the money ACTUALLY PAID for the returned items (net of coupon & coins).
      const coinsUsedTotal = Number((order as any).coinsUsed || 0);
      const coinDiscountPaise = Number((order as any).coinDiscountPaise || coinsToPaise(coinsUsedTotal));
      let refundAmountRupees = Number(order.grandTotal || 0);
      if (!isFullReturn && (netOrderProductPaise > 0 || orderAmountPaise > 0)) {
        if (orderCouponDiscountPaise > 0 && netOrderProductPaise > 0) {
          const orderGstPaise = rupeesToPaise(Number(order.gstAmount || 0));
          const gstSharePaise =
            orderGstPaise > 0
              ? Math.round((orderGstPaise * returnedNetProductPaise) / netOrderProductPaise)
              : 0;
          const coinSharePaise =
            coinDiscountPaise > 0 && orderAmountPaise > 0
              ? Math.round((coinDiscountPaise * returnedNetProductPaise) / orderAmountPaise)
              : 0;
          refundAmountRupees = Math.max(
            0,
            Math.min(
              Number(order.grandTotal || 0),
              Math.round(returnedNetProductPaise + gstSharePaise - coinSharePaise) / 100,
            ),
          );
        } else {
          const grossPaidBeforeCoinsPaise = Math.max(0, rupeesToPaise(order.grandTotal || 0) + coinDiscountPaise);
          const sharePaidPaise = Math.round(
            (grossPaidBeforeCoinsPaise * returnedItemsAmountPaise) / orderAmountPaise,
          );
          const shareCoinDiscountPaise = Math.round(
            (coinDiscountPaise * returnedItemsAmountPaise) / orderAmountPaise,
          );
          refundAmountRupees = Math.max(
            0,
            Math.min(
              Number(order.grandTotal || 0),
              Math.round(sharePaidPaise - shareCoinDiscountPaise) / 100,
            ),
          );
        }
      }

      const updated = await this.prisma.$transaction(async (tx) => {
        // Leave OrderReturn in REFUND_INITIATED for online payments until the
        // gateway refund settles; do NOT mark paymentStatus = REFUNDED before
        // initiateRefundForOrder() runs (it requires paymentStatus === COMPLETED).
        const newStatus = isCod ? "COD_REFUND_PENDING" : "REFUND_INITIATED";

        const result = await tx.orderReturn.update({
          where: { id: returnId },
          data: {
            qcStatus: "PASSED",
            qcNotes: dto.qcNotes || null,
            qcCompletedAt: now,
            status: newStatus,
            refundAmount: refundAmountRupees,
          },
        });

        if (dto.restockItems !== false) {
          const itemsToRestock = returnRecord.items
            .map((ri: any) => {
              const oi = ri.orderItem;
              if (!oi) return null;
              const qty = ri.quantity && ri.quantity > 0 ? Math.min(ri.quantity, oi.quantity) : oi.quantity;
              return {
                productId: oi.productId,
                variantId: oi.variantId ?? null,
                quantity: qty,
              };
            })
            .filter(Boolean) as Array<{ productId: string; variantId: string | null; quantity: number }>;
          await restoreOrderStockOnce(tx, order.id, itemsToRestock, {
            now,
            restock: true,
          });
        }

        if (this.kickCoinsService) {
          await this.kickCoinsService.handleReturnSettled(tx, {
            orderId: order.id,
            returnId,
            userId: order.userId,
            coinsUsedTotal,
            orderAmountPaise,
            returnedItemsAmountPaise,
            remainingOrderAmountPaise,
            isFullReturn,
            now,
          });
        }

        if (!isCod) {
          await tx.order.updateMany({
            where: {
              id: order.id,
              orderStatus: { not: isFullReturn ? OrderStatusEnum.RETURNED : OrderStatusEnum.DELIVERED },
            },
            data: {
              orderStatus: isFullReturn ? OrderStatusEnum.RETURNED : OrderStatusEnum.DELIVERED,
            },
          });
        }

        return result;
      });

      let onlineRefundInitiated = false;
      if (!isCod && this.paymentsService && refundAmountRupees > 0) {
        try {
          const refundRes = await this.paymentsService.initiateRefundForOrder({
            orderId: order.id,
            amount: refundAmountRupees,
            reason: `QC Passed — ${isFullReturn ? 'return' : 'partial return'} refund. ${dto.qcNotes || ""}`.trim(),
            actorType: "ADMIN",
            adminId,
          });
          onlineRefundInitiated = Boolean(refundRes?.refundInitiated);
          if (!onlineRefundInitiated) {
            this.logger.warn(
              `Online refund for return ${returnId} was not initiated by gateway: ${refundRes?.message || "unknown reason"}`,
            );
          }
        } catch (err: any) {
          this.logger.error(
            `Refund initiation failed for return ${returnId}: ${err.message}`,
          );
        }
      }

      if (!isCod && onlineRefundInitiated) {
        this.notificationsService.notifyRefundStatus({
          orderId: order.id,
          orderNumber: order.orderNumber,
          userId: order.userId,
          status: "ONLINE_REFUND_INITIATED",
          refundAmount: refundAmountRupees,
        });
      }

      this.logger.log(
        `Return ${returnId} QC PASSED. ${dto.restockItems !== false ? `Inventory restocked for ${returnRecord.items.length} item(s). ` : ""}${isCod ? "COD refund pending admin confirmation." : onlineRefundInitiated ? "Online refund initiated." : "Online refund pending initiation."}`,
      );

      return {
        success: true,
        message: isCod
          ? "QC passed. Inventory restocked. COD refund pending admin confirmation."
          : onlineRefundInitiated
            ? "QC passed. Inventory restocked. Refund initiated."
            : "QC passed. Inventory restocked. Refund queued for processing.",
        return: updated,
        qcStatus: "PASSED",
        restockedItems: dto.restockItems !== false ? returnRecord.items.length : 0,
        refundStatus: isCod
          ? "COD_REFUND_PENDING"
          : onlineRefundInitiated
            ? "REFUND_INITIATED"
            : "REFUND_PENDING",
      };
    }

    // Branch B: QC FAILED
    const updated = await this.prisma.orderReturn.update({
      where: { id: returnId },
      data: {
        qcStatus: "FAILED",
        qcNotes: dto.qcNotes || null,
        qcCompletedAt: now,
        status: "RETURN_REJECTED",
      },
    });

    this.notificationsService.notifyReturnStatus({
      orderId: order.id,
      orderNumber: order.orderNumber,
      userId: order.userId,
      status: "RETURN_RECEIVED",
    });

    this.logger.log(
      `Return ${returnId} QC FAILED. Return rejected. No restock, no refund.`,
    );

    return {
      success: true,
      message: "QC failed. Return rejected. No restock or refund.",
      return: updated,
      qcStatus: "FAILED",
      restockedItems: 0,
      refundStatus: "NONE",
    };
  }

  async confirmCodRefund(id: string, dto: ConfirmCodRefundDto, adminId?: string) {
    const order = await this.findOrderByIdOrNumber(id);

    if ((order.paymentMethod as string) !== "COD") {
      throw new BadRequestException("Order payment method is not COD");
    }

    if (order.orderStatus === OrderStatusEnum.RETURNED) {
      throw new ConflictException("Order has already been marked as returned / refunded");
    }

    const returnRecord = await this.prisma.orderReturn.findFirst({
      where: { orderId: order.id },
      orderBy: { createdAt: "desc" },
    });

    if (!returnRecord || !["RETURN_RECEIVED", "COD_REFUND_PENDING"].includes(returnRecord.status)) {
      throw new BadRequestException(
        "COD refund can only be processed after return receipt and QC (RETURN_RECEIVED or COD_REFUND_PENDING)",
      );
    }

    const refundAmount = dto.amount ?? order.grandTotal;

    if (refundAmount <= 0) {
      throw new BadRequestException("Refund amount must be greater than 0");
    }

    if (refundAmount > order.grandTotal) {
      throw new BadRequestException(
        `Refund amount (₹${refundAmount}) cannot exceed order total (₹${order.grandTotal})`,
      );
    }

    const now = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      const updateResult = await tx.order.updateMany({
        where: {
          id: order.id,
          orderStatus: { not: OrderStatusEnum.RETURNED },
        },
        data: {
          orderStatus: OrderStatusEnum.RETURNED,
          paymentStatus: PaymentStatusEnum.REFUNDED,
        },
      });

      if (updateResult.count === 0) {
        throw new ConflictException("Order is already marked as returned / refunded");
      }

      const updatedReturn = await tx.orderReturn.update({
        where: { id: returnRecord.id },
        data: {
          status: "COD_REFUNDED",
          refundAmount,
          transactionReference: dto.transactionReference,
          refundedAt: now,
        },
      });

      await tx.payment.create({
        data: {
          orderId: order.id,
          userId: order.userId,
          amount: refundAmount,
          currency: "INR",
          paymentMethod: order.paymentMethod,
          status: PaymentStatusEnum.REFUNDED,
          failureReason: `COD Refund: ${dto.transactionReference}. Notes: ${dto.notes || "N/A"}`,
        },
      });

      await tx.refundAudit.create({
        data: {
          orderId: order.id,
          orderReturnId: returnRecord.id,
          userId: order.userId,
          amount: refundAmount,
          currency: "INR",
          refundMethod: "COD",
          status: "COD_REFUNDED",
          provider: "MANUAL",
          transactionReference: dto.transactionReference,
          actorType: adminId ? "ADMIN" : "SYSTEM",
          initiatedByAdminId: adminId || null,
          confirmedByAdminId: adminId || null,
          initiatedAt: now,
          completedAt: now,
          idempotencyKey: `cod_refund_${returnRecord.id}`,
        },
      });

      return updatedReturn;
    });

    this.notificationsService.notifyRefundStatus({
      orderId: order.id,
      orderNumber: order.orderNumber,
      userId: order.userId,
      status: "COD_REFUND_SUCCESS",
      refundAmount: result?.refundAmount ?? refundAmount,
      transactionReference: dto.transactionReference,
    });

    return {
      success: true,
      message: "COD refund marked as successful",
      data: {
        orderId: order.id,
        orderNumber: order.orderNumber,
        refundAmount: Number((result?.refundAmount ?? refundAmount).toFixed(2)),
        currency: "INR",
        transactionReference: result?.transactionReference ?? dto.transactionReference,
        notes: dto.notes || null,
        refundedAt: result?.refundedAt ?? now,
        status: "COD_REFUNDED",
      },
    };
  }

  async processRefund(id: string, dto: AdminRefundOrderDto, adminId?: string) {
    const order = await this.findOrderByIdOrNumber(id);

    const refundAmount = dto.amount ?? order.grandTotal;

    if (refundAmount <= 0) {
      throw new BadRequestException('Refund amount must be greater than 0');
    }

    if (refundAmount > order.grandTotal) {
      throw new BadRequestException(
        `Refund amount (₹${refundAmount}) cannot exceed order total (₹${order.grandTotal})`,
      );
    }

    if (order.paymentMethod === PaymentMethodEnum.COD) {
      throw new BadRequestException(
        'This is a cash on delivery order, so there is no online payment to refund. Use "Mark COD Refund Completed" in its return.',
      );
    }

    if (dto.refundMethod && dto.refundMethod !== 'ORIGINAL_PAYMENT') {
      throw new BadRequestException(
        'Only refunds to the original payment method are supported.',
      );
    }

    if (order.paymentStatus !== PaymentStatusEnum.COMPLETED) {
      throw new BadRequestException(
        `Nothing to refund: the payment of this order is ${order.paymentStatus}.`,
      );
    }

    if (!this.paymentsService) {
      throw new BadRequestException('The payment service is not available.');
    }

    // Records the refund, updates the order and tells the customer, but only
    // once Razorpay has accepted it.
    const refund = await this.paymentsService.initiateRefundForOrder({
      orderId: order.id,
      amount: refundAmount,
      reason: [dto.reason, dto.notes].filter(Boolean).join(' - ').slice(0, 250),
      actorType: 'ADMIN',
      adminId,
      checkGatewayFirst: true,
    });

    if (!refund.refundInitiated) {
      throw new BadRequestException(refund.message);
    }

    return {
      success: true,
      message: 'Refund sent to Razorpay',
      data: {
        orderId: order.id,
        orderNumber: order.orderNumber,
        refundAmount: Number((refund.amount ?? refundAmount).toFixed(2)),
        currency: 'INR',
        reason: dto.reason,
        refundMethod: 'ORIGINAL_PAYMENT',
        providerRefundId: refund.providerRefundId ?? null,
        notes: dto.notes || null,
      },
    };
  }

  /**
   * GET /api/v1/admin/orders/:id/invoice
   * Generate tax invoice with compliant GST structure
   */

  /**
   * GET /api/v1/admin/orders/:id/invoice/pdf
   * Generate downloadable PDF invoice
   */
  async getOrderRefundHistory(id: string) {
    const order = await this.findOrderByIdOrNumber(id);

    const audits = await this.prisma.refundAudit.findMany({
      where: { orderId: order.id },
      orderBy: { createdAt: 'desc' },
    });

    const totalRefunded = audits
      .filter((a) => a.status === 'REFUNDED' || a.status === 'COD_REFUNDED')
      .reduce((sum, a) => sum + a.amount, 0);

    const pendingRefund = audits
      .filter((a) => a.status === 'REFUND_INITIATED')
      .reduce((sum, a) => sum + a.amount, 0);

    const failedRefund = audits
      .filter((a) => a.status === 'FAILED')
      .reduce((sum, a) => sum + a.amount, 0);

    return {
      success: true,
      summary: {
        totalRefundable: order.grandTotal,
        totalRefunded: Number(totalRefunded.toFixed(2)),
        pendingRefund: Number(pendingRefund.toFixed(2)),
        failedRefund: Number(failedRefund.toFixed(2)),
      },
      data: audits.map((a) => ({
        id: a.id,
        orderId: a.orderId,
        orderNumber: order.orderNumber,
        orderReturnId: a.orderReturnId,
        amount: a.amount,
        currency: a.currency,
        refundMethod: a.refundMethod,
        status: a.status,
        provider: a.provider,
        providerRefundId: a.providerRefundId,
        transactionReference: a.transactionReference,
        actorType: a.actorType,
        initiatedByAdminId: a.initiatedByAdminId,
        confirmedByAdminId: a.confirmedByAdminId,
        initiatedAt: a.initiatedAt,
        completedAt: a.completedAt,
        failedAt: a.failedAt,
        failureReason: a.failureReason,
        failureCode: a.failureCode,
        createdAt: a.createdAt,
      })),
    };
  }

  async getOrderInvoicePdf(id: string) {
    const order = await this.findOrderByIdOrNumber(id);

    let supportEmail = 'support@kickat.in';
    let supportPhone = '+91 82500 76618';
    let gstNumber: string | null = null;

    try {
      const generalSetting = await this.prisma.systemSetting.findFirst({ where: { group: 'general' } });
      if (generalSetting?.value && typeof generalSetting.value === 'object') {
        const val: any = generalSetting.value;
        if (val.supportEmail) supportEmail = val.supportEmail;
        if (val.supportPhone) supportPhone = val.supportPhone;
      }
      const taxSetting = await this.prisma.systemSetting.findFirst({ where: { group: 'tax' } });
      if (taxSetting?.value && typeof taxSetting.value === 'object') {
        const val: any = taxSetting.value;
        if (val.gstNumber) gstNumber = val.gstNumber;
      }
    } catch {
      // Graceful default settings fallback
    }

    const buffer = await this.invoicePdfService.generateInvoicePdf({
      orderNumber: order.orderNumber,
      createdAt: order.createdAt,
      subtotal: order.subtotal,
      couponCode: (order as any).couponCode ?? null,
      couponDiscount: ((order as any).couponDiscountPaise ?? 0) / 100,
      coinsUsed: (order as any).coinsUsed ?? 0,
      coinDiscount: ((order as any).coinDiscountPaise ?? 0) / 100,
      gstPercentage: order.gstPercentage,
      gstAmount: order.gstAmount,
      deliveryFee: order.deliveryFee,
      codFee: order.codFee,
      extraFeeName: order.extraFeeName,
      extraFeeAmount: order.extraFeeAmount,
      grandTotal: order.grandTotal,
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus,
      user: order.user,
      address: order.address,
      items: order.items,
      storeSettings: {
        supportEmail,
        supportPhone,
        gstNumber,
      },
    });

    return { buffer, orderNumber: order.orderNumber };
  }

  async getOrderInvoice(id: string) {
    const order = await this.findOrderByIdOrNumber(id);

    const taxSettings = this.settingsService ? await this.settingsService.getTaxSettingsRaw() : null;
    const rawDefaultPct = Number(taxSettings?.gstPercentage ?? 18);
    const defaultGstPercentage = Number.isFinite(rawDefaultPct) && rawDefaultPct > 0 ? rawDefaultPct : 18;
    const gstPercentage = order.gstPercentage && order.gstPercentage > 0 ? order.gstPercentage : defaultGstPercentage;
    const taxAmount =
      order.gstAmount && order.gstAmount > 0
        ? order.gstAmount
        : Number(((order.subtotal * gstPercentage) / (100 + gstPercentage)).toFixed(2));
    const cgst = Number((taxAmount / 2).toFixed(2));
    const sgst = Number((taxAmount / 2).toFixed(2));

    const invoiceItems = order.items.map((item) => {
      const itemTax = Number(((item.totalPrice * gstPercentage) / (100 + gstPercentage)).toFixed(2));
      return {
        id: item.id,
        productId: item.productId,
        productName: item.productName,
        variantName: item.variantName,
        quantity: item.quantity,
        unitPrice: item.price,
        totalPrice: item.totalPrice,
        taxRate: `${gstPercentage}%`,
        taxAmount: itemTax,
      };
    });

    return {
      success: true,
      data: {
        invoiceNumber: `INV-${order.orderNumber}`,
        invoiceDate: order.createdAt,
        orderId: order.id,
        orderNumber: order.orderNumber,
        customer: {
          id: order.user?.id || order.userId,
          name: order.user?.name || 'Customer',
          email: order.user?.email || null,
          phone: order.user?.phone || null,
        },
        billingAddress: order.address,
        shippingAddress: order.address,
        items: invoiceItems,
        summary: {
          subtotal: order.subtotal,
          couponCode: (order as any).couponCode ?? null,
          couponDiscount: ((order as any).couponDiscountPaise ?? 0) / 100,
          coinsUsed: (order as any).coinsUsed ?? 0,
          coinDiscount: ((order as any).coinDiscountPaise ?? 0) / 100,
          taxBreakdown: {
            cgst,
            sgst,
            totalTax: taxAmount,
          },
          deliveryFee: order.deliveryFee,
          grandTotal: order.grandTotal,
        },
        payment: {
          method: order.paymentMethod,
          status: order.paymentStatus,
        },
        downloadUrl: `/api/v1/admin/orders/${order.id}/invoice/pdf`,
      },
    };
  }

  /**
   * GET /api/v1/admin/orders/:id/packing-slip
   * Generate warehouse packing slip for fulfillment
   */
  async getPackingSlip(id: string) {
    const order = await this.findOrderByIdOrNumber(id);

    const totalUnits = order.items.reduce((sum, i) => sum + i.quantity, 0);

    const packageItems = order.items.map((item, index) => ({
      itemNumber: index + 1,
      productId: item.productId,
      variantId: item.variantId,
      productName: item.productName,
      variantName: item.variantName || 'Standard',
      quantity: item.quantity,
      picked: false,
    }));

    return {
      success: true,
      data: {
        slipNumber: `PACK-${order.orderNumber}`,
        orderNumber: order.orderNumber,
        orderDate: order.createdAt,
        customer: {
          name: order.user?.name || 'Customer',
          phone: order.user?.phone || null,
        },
        shippingAddress: order.address,
        deliverySlot: order.deliverySlot || 'Standard Delivery',
        deliveryInstructions: order.deliveryInstructions || null,
        courierPartner: order.courierPartner || 'Assigned on Dispatch',
        trackingNumber: order.trackingNumber || 'Pending',
        packageItems,
        totalItemsCount: order.items.length,
        totalUnitsCount: totalUnits,
        barcode: order.orderNumber,
        generatedAt: new Date().toISOString(),
      },
    };
  }
}
