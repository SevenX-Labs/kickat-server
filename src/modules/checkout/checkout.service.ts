import { StockAlertService } from "../notifications/stock-alert.service";
import { NotificationsService } from "../notifications/notifications.service";
import { calculateFeesHelper, roundCurrency } from "../cart/cart.service";
import { CartService } from "../cart/cart.service";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
import { CacheKeys } from '../../common/redis/cache-keys';
import { SettingsService } from '../admin/settings/settings.service';
import { resolveEffectiveUnitPrice } from '../../common/utils/pricing.util';
import { ConfigService } from '@nestjs/config';
import { PaymentsService } from '../payments/payments.service';
import { PaymentMethodType } from '../payments/dto/create-payment-order.dto';
import { ShippingService } from '../admin/shipping/shipping.service'; import { Optional } from '@nestjs/common';
import { KickCoinsService } from '../kickcoins/kickcoins.service';
import { rupeesToPaise } from '../kickcoins/kickcoins-rules.util';
import { CouponsService } from '../coupons/coupons.service';
import { ValidateAddressDto } from './dto/validate-address.dto';
import {
  CheckoutPaymentMethodEnum,
  PlaceOrderDto,
} from './dto/place-order.dto';

@Injectable()
export class CheckoutService {
  private readonly logger = new Logger(CheckoutService.name);
  private readonly serviceabilityCacheTtlSeconds = 900;
  private readonly inFlightServiceability = new Map<
    string,
    Promise<{ isServiceable: boolean; codAvailable: boolean }>
  >();

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly settingsService: SettingsService,
    private readonly notificationsService: NotificationsService,
    private readonly stockAlertService: StockAlertService,
    private readonly cartService: CartService,
    @Optional() private readonly shippingService?: ShippingService,
    @Optional() private readonly paymentsService?: PaymentsService,
    @Optional() private readonly configService?: ConfigService,
    @Optional() private readonly kickCoinsService?: KickCoinsService,
    @Optional() private readonly couponsService?: CouponsService,
  ) {}

  /**
   * Issue 2: an online payment order is created hidden (PENDING) and the
   * Razorpay order is prepared here, so the client can open the gateway
   * straight from the place-order response.
   *
   * Returns null when no gateway order could be prepared; the client then
   * falls back to POST /payments/create-order, which keeps the previous
   * two-call flow working.
   */
  private async prepareOnlinePayment(
    userId: string,
    order: { id: string; grandTotal: number },
    dto: PlaceOrderDto,
  ) {
    if (!this.paymentsService) {
      return null;
    }

    try {
      // Reuse a still-open gateway attempt: idempotent replays of
      // place-order and the "try again" button must not create a second
      // Razorpay order for the same pending order.
      const existing = await this.prisma.payment.findFirst({
        where: {
          orderId: order.id,
          userId,
          status: 'PENDING',
          razorpayOrderId: { not: null },
        },
        orderBy: { createdAt: 'desc' },
      });

      if (existing) {
        return {
          paymentId: existing.id,
          razorpayOrderId: existing.razorpayOrderId,
          amount: existing.amount,
          currency: existing.currency,
          status: existing.status,
          paymentMethod: existing.paymentMethod.toLowerCase(),
          key: this.paymentsService.getGatewayKeyId(),
        };
      }

      const created = await this.paymentsService.createPaymentOrder(
        userId,
        randomUUID(),
        {
          orderId: order.id,
          paymentMethod:
            dto.paymentMethod.toLowerCase() as PaymentMethodType,
          upiId: dto.upiId,
          savedCardId: dto.savedCardId,
          walletProvider: dto.walletProvider?.toLowerCase(),
          bankCode: dto.bankCode,
        },
      );

      return {
        paymentId: created.paymentId,
        razorpayOrderId: created.razorpayOrderId,
        amount: created.amount,
        currency: created.currency,
        status: created.status,
        paymentMethod: created.paymentMethod,
        key: created.key,
      };
    } catch (err: any) {
      this.logger.error(
        `Could not prepare gateway payment for order ${order.id}: ${err?.message || err}`,
      );
      return null;
    }
  }

  private async computeFees(
    subtotal: number,
    applyOptionalExtraFee: boolean = false,
    paymentMethod?: string,
    couponDiscount: number = 0,
  ) {
    const [delivery, tax, payment] = await Promise.all([
      this.settingsService.getDeliverySettingsRaw(),
      this.settingsService.getTaxSettingsRaw(),
      this.settingsService.getPaymentSettingsRaw(),
    ]);

    return calculateFeesHelper(
      subtotal,
      delivery,
      tax,
      applyOptionalExtraFee,
      paymentMethod,
      payment,
      couponDiscount,
    );
  }

  private async isCustomerVip(userId?: string): Promise<boolean> {
    if (!userId || typeof this.prisma.user?.findUnique !== 'function') {
      return false;
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { isVip: true },
    });
    return Boolean(user?.isVip);
  }

  private async computeDeliveryFee(subtotal: number): Promise<number> {
    const fees = await this.computeFees(subtotal);
    return fees.deliveryFee;
  }

  /**
   * GET /checkout
   */
  async getCheckout(
    userId: string,
    buyNowParams?: {
      buyNowProductId?: string;
      buyNowVariantId?: string;
      buyNowQuantity?: number;
    },
  ) {
    if (buyNowParams?.buyNowProductId) {
      const product = await this.prisma.product.findUnique({
        where: { id: buyNowParams.buyNowProductId },
      });
      if (!product || product.deletedAt !== null || product.status !== "ACTIVE") {
        throw new NotFoundException("Product not found or inactive");
      }

      let variant: any = null;
      if (buyNowParams.buyNowVariantId) {
        variant = await this.prisma.productVariant.findUnique({
          where: { id: buyNowParams.buyNowVariantId },
        });
        if (!variant || variant.productId !== product.id) {
          throw new NotFoundException("Product variant not found");
        }
      }

      const availableStock = variant ? variant.stock : product.stock;
      const qty = buyNowParams.buyNowQuantity || 1;
      if (qty > availableStock) {
        throw new ConflictException("Insufficient stock available");
      }

      const isVip = await this.isCustomerVip(userId);
      const unitPrice = resolveEffectiveUnitPrice(
        variant ? variant : product,
        isVip,
      );
      const originalPrice = variant ? variant.price : product.price;
      const subtotal = unitPrice * qty;
      const baseFees = await this.computeFees(subtotal);
      const couponEval = this.couponsService
        ? await this.couponsService.evaluateForCustomer(userId, {
            orderAmountPaise: rupeesToPaise(subtotal),
            grandTotalBeforeCouponPaise: rupeesToPaise(baseFees.grandTotal),
          })
        : null;
      const fees = couponEval?.applied
        ? await this.computeFees(subtotal, false, undefined, couponEval.applied.discountRupees)
        : baseFees;
      const kickcoins = this.kickCoinsService
        ? await this.kickCoinsService.getCheckoutQuote(userId, {
            orderAmountPaise: Math.max(0, rupeesToPaise(subtotal) - (couponEval?.applied?.discountPaise ?? 0)),
            grandTotalBeforeCoinsPaise: rupeesToPaise(fees.grandTotal),
            hasActiveCoupon: Boolean(couponEval?.applied),
          })
        : null;

      const addresses = await this.prisma.address.findMany({
        where: { userId },
        orderBy: { isDefault: "desc" },
      });

      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
      const stockReservation = await this.prisma.stockReservation.create({
        data: { userId, expiresAt },
      });

      return {
        success: true,
        isBuyNow: true,
        buyNowItem: {
          productId: product.id,
          variantId: variant?.id,
          title: product.name,
          variantName: variant?.name || null,
          sku: variant?.sku || product.sku || null,
          image: (variant?.images && variant.images[0]) || (product.images && product.images[0]) || null,
          price: unitPrice,
          originalPrice,
          quantity: qty,
          itemTotal: subtotal,
        },
        summary: {
          itemCount: qty,
          ...fees,
        },
        ...(couponEval?.applied
          ? { coupon: { ...couponEval.applied, autoApplied: couponEval.autoApplied } }
          : {}),
        ...(kickcoins ? { kickcoins } : {}),
        addresses,
        paymentMethods: ["UPI", "CARD", "WALLET", "NETBANKING", "COD"],
        stockReservation: {
          reservationId: stockReservation.id,
          expiresAt: stockReservation.expiresAt,
        },
      };
    }

    // The cart lives in Redis; without this, checkout can be empty or show an old cart
    await this.cartService.syncCartToDb(userId);
    const cartItems = await this.prisma.cartItem.findMany({
      where: { userId },
      include: {
        product: true,
        variant: true,
      },
    });

    if (cartItems.length === 0) {
      throw new ConflictException('Cart is empty');
    }

    const addresses = await this.prisma.address.findMany({
      where: { userId },
      orderBy: { isDefault: 'desc' },
    });

    const isVip = await this.isCustomerVip(userId);
    let subtotal = 0;
    for (const item of cartItems) {
      const price = resolveEffectiveUnitPrice(
        item.variant ? item.variant : item.product,
        isVip,
      );
      subtotal += price * item.quantity;
    }

    const baseFees = await this.computeFees(subtotal);
    const couponEval = this.couponsService
      ? await this.couponsService.evaluateForCustomer(userId, {
          orderAmountPaise: rupeesToPaise(subtotal),
          grandTotalBeforeCouponPaise: rupeesToPaise(baseFees.grandTotal),
        })
      : null;
    const fees = couponEval?.applied
      ? await this.computeFees(subtotal, false, undefined, couponEval.applied.discountRupees)
      : baseFees;
    const kickcoins = this.kickCoinsService
      ? await this.kickCoinsService.getCheckoutQuote(userId, {
          orderAmountPaise: Math.max(0, rupeesToPaise(subtotal) - (couponEval?.applied?.discountPaise ?? 0)),
          grandTotalBeforeCoinsPaise: rupeesToPaise(fees.grandTotal),
          hasActiveCoupon: Boolean(couponEval?.applied),
        })
      : null;

    // Trigger/Upsert 10-minute stock reservation
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    const stockReservation = await this.prisma.stockReservation.create({
      data: {
        userId,
        expiresAt,
      },
    });

    return {
      success: true,
      summary: {
        itemCount: cartItems.reduce((acc, i) => acc + i.quantity, 0),
        ...fees,
      },
      ...(couponEval?.applied
        ? { coupon: { ...couponEval.applied, autoApplied: couponEval.autoApplied } }
        : {}),
      ...(kickcoins ? { kickcoins } : {}),
      addresses,
      paymentMethods: ['UPI', 'CARD', 'WALLET', 'NETBANKING', 'COD'],
      stockReservation: {
        reservationId: stockReservation.id,
        expiresAt: stockReservation.expiresAt,
      },
    };
  }

  /**
   * Helper to check destination PIN serviceability and payment eligibility with the active shipping provider
   */
  private formatServiceabilityResult(
    outcome: { isServiceable: boolean; codAvailable: boolean },
    isCod: boolean,
  ): {
    serviceable: boolean;
    codAvailable: boolean;
    prepaidAvailable: boolean;
    message?: string;
  } {
    if (!outcome.isServiceable) {
      return {
        serviceable: false,
        codAvailable: false,
        prepaidAvailable: false,
        message: 'Delivery is currently unavailable for this pincode.',
      };
    }

    return {
      serviceable: true,
      codAvailable: outcome.codAvailable,
      prepaidAvailable: true,
      message:
        isCod && !outcome.codAvailable
          ? 'Cash on Delivery is unavailable for this delivery pincode'
          : undefined,
    };
  }

  private async resolveProviderServiceability(
    provider: any,
    pickupPostcode: string,
    pincode: string,
    weightKg: number,
  ): Promise<{ isServiceable: boolean; codAvailable: boolean }> {
    const normalizedWeight = Number(weightKg || 0.5);
    const cacheKey = CacheKeys.shippingServiceability(
      `checkout:${provider.providerName}:${pickupPostcode}:${pincode}:${normalizedWeight.toFixed(2)}`,
    );

    if (typeof this.redis?.get === 'function') {
      try {
        const cached = await this.redis.get<{
          isServiceable: boolean;
          codAvailable: boolean;
        }>(cacheKey);
        if (cached && typeof cached.isServiceable === 'boolean') {
          return cached;
        }
      } catch {
        // Fall through to live provider lookup if Redis read fails
      }
    }

    const existingPromise = this.inFlightServiceability.get(cacheKey);
    if (existingPromise) {
      return existingPromise;
    }

    const lookupPromise = (async () => {
      const check = await provider.checkServiceability({
        pickupPostcode,
        deliveryPostcode: pincode,
        weight: normalizedWeight,
        cod: true,
      });

      const normalized = {
        isServiceable: Boolean(check?.isServiceable),
        codAvailable: Boolean(check?.codAvailable),
      };

      if (check && typeof this.redis?.set === 'function') {
        try {
          await this.redis.set(cacheKey, normalized, this.serviceabilityCacheTtlSeconds);
        } catch {
          // Non-fatal: cache write failure should not fail checkout
        }
      }

      return normalized;
    })().finally(() => {
      this.inFlightServiceability.delete(cacheKey);
    });

    this.inFlightServiceability.set(cacheKey, lookupPromise);
    return lookupPromise;
  }

  private async checkShippingServiceability(
    pincode: string,
    isCod: boolean,
    weightKg: number = 0.5,
  ): Promise<{
    serviceable: boolean;
    codAvailable: boolean;
    prepaidAvailable: boolean;
    message?: string;
  }> {
    if (!this.shippingService) {
      return {
        serviceable: true,
        codAvailable: true,
        prepaidAvailable: true,
      };
    }

    const provider = this.shippingService.getShippingProvider();
    if (
      !provider ||
      provider.providerName === 'UNCONFIGURED' ||
      typeof provider.checkServiceability !== 'function'
    ) {
      return {
        serviceable: true,
        codAvailable: true,
        prepaidAvailable: true,
      };
    }

    try {
      const pickupPostcode =
        this.shippingService.resolveConfiguredPickupPincode?.() || '721643';

      const outcome = await this.resolveProviderServiceability(
        provider,
        pickupPostcode,
        pincode,
        weightKg,
      );
      return this.formatServiceabilityResult(outcome, isCod);
    } catch (err: any) {
      this.logger.error(
        `Failed to verify shipping serviceability for pincode ${pincode}: ${err?.message || err}`,
      );
      return {
        serviceable: false,
        codAvailable: false,
        prepaidAvailable: false,
        message: 'Could not verify delivery serviceability right now. Please try again.',
      };
    }
  }

  /**
   * POST /checkout/validate-address
   */
  async validateAddress(userId: string, dto: ValidateAddressDto) {
    let targetAddress: any = null;

    if (dto.addressId) {
      targetAddress = await this.prisma.address.findFirst({
        where: { id: dto.addressId, userId },
      });
      if (!targetAddress) {
        throw new NotFoundException('Address not found');
      }
    } else if (dto.address) {
      targetAddress = dto.address;
    } else {
      throw new BadRequestException(
        'Either addressId or address payload must be provided',
      );
    }

    const pincode = targetAddress.pincode;
    if (!pincode || !/^\d{6}$/.test(pincode) || pincode.startsWith('0')) {
      return {
        success: true,
        serviceable: false,
        deliveryCharge: 0,
        estimatedDays: '2-4 business days',
        address: targetAddress,
        message: 'Unserviceable pincode',
      };
    }

    // Run cart lookup, VIP tier check, and live serviceability check in parallel
    const [cartItems, isVip, check] = await Promise.all([
      this.prisma.cartItem.findMany({
        where: { userId },
        include: { product: true, variant: true },
      }),
      this.isCustomerVip(userId),
      this.checkShippingServiceability(pincode, false),
    ]);

    let cartSubtotal = 0;
    for (const item of cartItems) {
      const price = resolveEffectiveUnitPrice(
        item.variant ? item.variant : item.product,
        isVip,
      );
      cartSubtotal += price * item.quantity;
    }

    const deliveryFee = await this.computeDeliveryFee(cartSubtotal);
    if (!check.serviceable && !check.prepaidAvailable && !check.codAvailable) {
      return {
        success: true,
        serviceable: false,
        deliveryCharge: deliveryFee,
        estimatedDays: '2-4 business days',
        address: targetAddress,
        message: check.message || 'Pincode is currently not serviceable',
      };
    }

    return {
      success: true,
      serviceable: true,
      deliveryCharge: deliveryFee,
      estimatedDays: '2-4 business days',
      address: targetAddress,
      message: check.message,
    };
  }

  /**
   * GET /checkout/payment-methods
   */
  async getPaymentMethods(orderAmount: number, pincode: string) {
    if (!orderAmount || orderAmount <= 0) {
      throw new BadRequestException('orderAmount must be a positive number');
    }

    if (!pincode || !/^\d{6}$/.test(pincode)) {
      throw new BadRequestException('pincode must be exactly 6 digits');
    }

    const [paymentSettings, shippingCheck] = await Promise.all([
      this.settingsService.getPaymentSettingsRaw(),
      this.checkShippingServiceability(pincode, true),
    ]);

    let codEnabled = Boolean(paymentSettings.cod?.enabled ?? true);
    const upiEnabled = Boolean(paymentSettings.upi?.enabled ?? true);
    const cardEnabled = Boolean(paymentSettings.card?.enabled ?? true);
    const codExtraFeeEnabled = paymentSettings.cod?.extraFeeEnabled !== false;
    const codExtraFee = (codExtraFeeEnabled && codEnabled) ? Number(paymentSettings.cod?.extraFee ?? 0) : 0;

    let codReason = codEnabled ? undefined : 'COD payment method is currently disabled';

    if (codEnabled && !shippingCheck.codAvailable) {
      codEnabled = false;
      codReason = 'Cash on Delivery is unavailable for this delivery pincode';
    }

    return {
      success: true,
      orderAmount,
      pincode,
      methods: [
        { type: 'UPI', name: 'UPI / QR Code', available: upiEnabled },
        { type: 'CARD', name: 'Credit / Debit Card', available: cardEnabled },
        { type: 'WALLET', name: 'Digital Wallets', available: true },
        { type: 'NETBANKING', name: 'Net Banking', available: true },
        {
          type: 'COD',
          name: 'Cash on Delivery',
          available: codEnabled,
          extraFee: codExtraFee,
          reason: codReason,
        },
      ],
    };
  }

  /**
   * POST /checkout/place-order
   */
  async placeOrder(
    userId: string,
    idempotencyKey: string,
    dto: PlaceOrderDto,
  ) {
    if (!idempotencyKey || !/^[a-fA-F0-9-]{36}$/.test(idempotencyKey)) {
      throw new BadRequestException(
        'Idempotency-Key header is required and must be a valid UUID v4',
      );
    }

    const isOnlinePayment =
      dto.paymentMethod !== CheckoutPaymentMethodEnum.COD;

    // Fetch payment settings and idempotency record in parallel
    const [paymentSettings, existingOrder] = await Promise.all([
      this.settingsService.getPaymentSettingsRaw(),
      this.prisma.order.findUnique({ where: { idempotencyKey } }),
    ]);

    // Check payment method enablement
    if (dto.paymentMethod === CheckoutPaymentMethodEnum.COD && !paymentSettings.cod?.enabled) {
      throw new UnprocessableEntityException('COD payment method is currently disabled');
    }
    if (dto.paymentMethod === CheckoutPaymentMethodEnum.UPI && !paymentSettings.upi?.enabled) {
      throw new UnprocessableEntityException('UPI payment method is currently disabled');
    }
    if (dto.paymentMethod === CheckoutPaymentMethodEnum.CARD && !paymentSettings.card?.enabled) {
      throw new UnprocessableEntityException('Card payment method is currently disabled');
    }

    if (existingOrder) {
      if (existingOrder.userId !== userId) {
        throw new ConflictException('Idempotency key already used');
      }
      return {
        success: true,
        message: 'Order already placed (idempotent response)',
        orderId: existingOrder.id,
        orderNumber: existingOrder.orderNumber,
        status: existingOrder.orderStatus,
        grandTotal: existingOrder.grandTotal,
        // Additive: an unpaid online order replayed with the same
        // idempotency key hands back the same gateway attempt so the client
        // can re-open Razorpay instead of creating another order.
        ...(isOnlinePayment && existingOrder.orderStatus === 'PENDING'
          ? {
              requiresPayment: true,
              payment: await this.prepareOnlinePayment(
                userId,
                existingOrder,
                dto,
              ),
            }
          : {}),
      };
    }

    const isDirectBuyNow = !!dto.buyNowItem;

    const loadCartOrBuyNowItems = async (): Promise<
      Array<{
        productId: string;
        variantId?: string | null;
        quantity: number;
        product: any;
        variant: any;
      }>
    > => {
      if (isDirectBuyNow && dto.buyNowItem) {
        const [product, variant] = await Promise.all([
          this.prisma.product.findUnique({
            where: { id: dto.buyNowItem.productId },
          }),
          dto.buyNowItem.variantId
            ? this.prisma.productVariant.findUnique({
                where: { id: dto.buyNowItem.variantId },
              })
            : Promise.resolve(null),
        ]);
        if (!product || product.deletedAt !== null || product.status !== 'ACTIVE') {
          throw new ConflictException(`Product ${product?.name || 'selected'} is no longer available`);
        }
        if (dto.buyNowItem.variantId && (!variant || variant.productId !== product.id)) {
          throw new ConflictException(`Selected variant does not belong to product ${product.name}`);
        }
        return [
          {
            productId: product.id,
            variantId: dto.buyNowItem.variantId || null,
            quantity: dto.buyNowItem.quantity,
            product,
            variant,
          },
        ];
      }

      // Sync Redis cart → DB before reading, so DB has the latest state
      await this.cartService.syncCartToDb(userId);
      const fetchedItems = await this.prisma.cartItem.findMany({
        where: { userId },
        include: { product: true, variant: true },
      });
      if (fetchedItems.length === 0) {
        throw new ConflictException('Cart is empty or changed');
      }
      return fetchedItems;
    };

    // Fetch stock reservation, order items, delivery address, and VIP tier in parallel
    const [existingReservation, cartItems, address, isVip] = await Promise.all([
      this.prisma.stockReservation.findFirst({
        where: {
          userId,
          isFulfilled: false,
          expiresAt: { gt: new Date() },
        },
        orderBy: { createdAt: 'desc' },
      }),
      loadCartOrBuyNowItems(),
      this.prisma.address.findFirst({
        where: { id: dto.addressId, userId },
      }),
      this.isCustomerVip(userId),
    ]);

    if (!address) {
      throw new NotFoundException('Address not found');
    }

    const reservation =
      existingReservation ||
      (await this.prisma.stockReservation.create({
        data: {
          userId,
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        },
      }));

    // Payment method payload validation (optional gateway details)
    if (dto.paymentMethod === CheckoutPaymentMethodEnum.UPI && !dto.upiId) {
      // Default UPI identifier if missing
      dto.upiId = 'qr@razorpay';
    }

    // Revalidate products and variants & calculate subtotal
    let subtotal = 0;
    const orderItemDataList: any[] = [];

    for (const item of cartItems) {
      if (!item.product || item.product.deletedAt !== null || item.product.status !== "ACTIVE") {
        throw new ConflictException(`Product ${item.product?.name || "in cart"} is no longer available`);
      }

      if (item.variantId) {
        if (!item.variant) {
          throw new ConflictException(`Selected variant for ${item.product.name} is no longer available`);
        }
        if (item.variant.productId !== item.productId) {
          throw new ConflictException(`Variant ${item.variant.name} does not belong to product ${item.product.name}`);
        }
      }

      const price = resolveEffectiveUnitPrice(
        item.variant ? item.variant : item.product,
        isVip,
      );
      const totalPrice = price * item.quantity;
      subtotal += totalPrice;

      orderItemDataList.push({
        productId: item.productId,
        variantId: item.variantId,
        quantity: item.quantity,
        price,
        totalPrice,
        productName: item.product.name,
        variantName: item.variant ? item.variant.name : null,
      });
    }

    const destinationPincode = address.pincode ? String(address.pincode).trim() : null;
    if (
      destinationPincode &&
      (!/^\d{6}$/.test(destinationPincode) || destinationPincode.startsWith('0'))
    ) {
      throw new BadRequestException('Destination pincode is invalid or unserviceable');
    }

    const shouldValidateWeight = Boolean(
      this.shippingService && typeof this.shippingService.calculateOrderWeight === 'function',
    );

    // Run weight validation, destination serviceability, and live fee calculation in parallel
    const [orderWeight, shippingCheck, fees] = await Promise.all([
      shouldValidateWeight
        ? this.shippingService!.calculateOrderWeight(
            cartItems.map((item) => ({
              productId: item.productId,
              variantId: item.variantId,
              quantity: item.quantity,
              productName: item.product.name,
              variantName: item.variant?.name,
            })),
          )
        : Promise.resolve(null),
      destinationPincode
        ? this.checkShippingServiceability(destinationPincode, !isOnlinePayment)
        : Promise.resolve(null),
      this.computeFees(subtotal, dto.applyExtraFee ?? false, dto.paymentMethod),
    ]);

    if (
      shouldValidateWeight &&
      (typeof orderWeight !== 'number' || isNaN(orderWeight) || orderWeight <= 0)
    ) {
      throw new BadRequestException(
        'Unable to determine valid shipping weight for order items. Please contact support.',
      );
    }

    if (shippingCheck) {
      if (!shippingCheck.serviceable) {
        throw new BadRequestException(
          shippingCheck.message || 'Delivery is currently unavailable for this destination address',
        );
      }
      if (!isOnlinePayment && !shippingCheck.codAvailable) {
        throw new BadRequestException('Cash on Delivery is unavailable for this delivery pincode');
      }
    }

    const rawOrderAmountPaise = rupeesToPaise(subtotal);
    const baseGrandTotalBeforeCouponPaise = rupeesToPaise(fees.grandTotal);

    // Preview coupon discount before COD limits & expectedTotal check.
    // The authoritative row-locked reservation happens inside the DB transaction below.
    let previewCouponDiscountPaise = 0;
    let previewCouponApplied = false;
    if (this.couponsService) {
      const hasExplicitCoupon = Boolean(dto.couponCode && dto.couponCode.trim());
      const couponPreview = await this.couponsService.evaluateForCustomer(userId, {
        code: hasExplicitCoupon ? dto.couponCode : undefined,
        skipAutoApply: Boolean(dto.skipAutoApply),
        orderAmountPaise: rawOrderAmountPaise,
        grandTotalBeforeCouponPaise: baseGrandTotalBeforeCouponPaise,
      });
      if (hasExplicitCoupon && !couponPreview.applied) {
        throw new BadRequestException(couponPreview.error || 'This coupon cannot be applied.');
      }
      if (couponPreview.applied) {
        previewCouponDiscountPaise = couponPreview.applied.discountPaise;
        previewCouponApplied = true;
      }
    }

    const effectiveFees =
      previewCouponDiscountPaise > 0
        ? await this.computeFees(
            subtotal,
            dto.applyExtraFee ?? false,
            dto.paymentMethod,
            previewCouponDiscountPaise / 100,
          )
        : fees;

    const deliveryFee = effectiveFees.deliveryFee;
    const codFee = effectiveFees.codFee;
    const grandTotalBeforeCoins = effectiveFees.grandTotal;
    const orderAmountPaise = Math.max(0, rawOrderAmountPaise - previewCouponDiscountPaise);
    const grandTotalBeforeCoinsPaise = rupeesToPaise(grandTotalBeforeCoins);
    const effectiveHasActiveCoupon = Boolean(dto.hasActiveCoupon || previewCouponApplied);

    // Preview KickCoins discount only for COD min/max & expectedTotal checks.
    // Coupons and KickCoins are mutually exclusive (coupon wins when active).
    let previewCoinDiscountPaise = 0;
    if (dto.useKickCoins && this.kickCoinsService && !effectiveHasActiveCoupon) {
      const quote = await this.kickCoinsService.getCheckoutQuote(userId, {
        orderAmountPaise,
        grandTotalBeforeCoinsPaise,
        hasActiveCoupon: effectiveHasActiveCoupon,
      });
      if (quote.eligible) {
        previewCoinDiscountPaise = quote.discountPaise;
      }
    }
    const grandTotal = roundCurrency(
      Math.max(1, grandTotalBeforeCoins - previewCoinDiscountPaise / 100),
    );

    if (!isOnlinePayment) {
      // 0 is treated as "no limit".
      const codMin = Number(paymentSettings.cod?.minOrderAmount ?? 0);
      const codMax = Number(paymentSettings.cod?.maxOrderAmount ?? 0);
      if (codMin > 0 && grandTotal < codMin) {
        throw new UnprocessableEntityException(
          `Cash on Delivery is available for orders of ₹${codMin} or more`,
        );
      }
      if (codMax > 0 && grandTotal > codMax) {
        throw new UnprocessableEntityException(
          `Cash on Delivery is available for orders up to ₹${codMax}`,
        );
      }
    }

    if (dto.expectedTotal !== undefined && Math.abs(grandTotal - dto.expectedTotal) > 1.0) {
      throw new ConflictException(
        "Cart total has changed due to updated fee settings. Please review your total before completing checkout."
      );
    }
    const orderNumber = `ORD-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;

    // Acquire distributed locks for all cart items in parallel
    const lockToken = randomUUID();
    const lockKeys = cartItems.map((item) =>
      CacheKeys.stockLock(item.variantId || item.productId),
    );
    const lockResults = await Promise.all(
      lockKeys.map((lockKey) => this.redis.setNX(lockKey, lockToken, 3000)),
    );
    const acquiredLocks = lockKeys.filter((_, idx) => lockResults[idx]);

    try {
      // Execute atomic stock deduction, order creation, cart clearing, and reservation fulfillment in one transaction
      const stockChangeEvents: Array<{ productId: string; variantId?: string | null; previousStock: number; newStock: number; productName?: string; variantName?: string | null }> = [];
      let issuedScratchCard: any = null;
      let appliedCouponSummary: {
        code: string;
        discountPaise: number;
        discountRupees: number;
        autoApplied: boolean;
      } | null = null;
      const order = await this.prisma.$transaction(async (tx) => {
        // 1. Stock.
        //
        // Online payments (UPI/card/wallet/netbanking): the order is created
        // hidden and unpaid, so stock must NOT be taken here — an abandoned
        // Razorpay screen would otherwise strand it. Availability is still
        // checked so the customer is not sent to the gateway for an
        // out-of-stock cart. The real deduction happens once the payment is
        // confirmed (PaymentsService.promoteOrderAfterPayment), covered by the
        // stock reservation in the meantime.
        //
        // COD: unchanged — deduct atomically at placement.
        if (isOnlinePayment) {
          for (const item of cartItems) {
            const available = item.variantId
              ? (
                  await tx.productVariant.findUnique({
                    where: { id: item.variantId },
                    select: { stock: true },
                  })
                )?.stock ?? 0
              : (
                  await tx.product.findUnique({
                    where: { id: item.productId },
                    select: { stock: true },
                  })
                )?.stock ?? 0;

            if (available < item.quantity) {
              throw new ConflictException(
                item.variantId
                  ? `Insufficient stock for ${item.product.name} (${item.variant?.name || 'selected variant'})`
                  : `Insufficient stock for ${item.product.name}`,
              );
            }
          }
        }

        for (const item of isOnlinePayment ? [] : cartItems) {
          if (item.variantId) {
            const currentVariant = await tx.productVariant.findUnique({
              where: { id: item.variantId },
              select: { stock: true, name: true, product: { select: { name: true } } },
            });
            const prevStock = currentVariant ? currentVariant.stock : 0;

            const updated = await tx.productVariant.updateMany({
              where: {
                id: item.variantId,
                stock: { gte: item.quantity },
              },
              data: {
                stock: { decrement: item.quantity },
              },
            });

            if (updated.count > 0) {
              stockChangeEvents.push({
                productId: item.productId,
                variantId: item.variantId,
                previousStock: prevStock,
                newStock: prevStock - item.quantity,
                productName: item.product.name,
                variantName: item.variant?.name,
              });
            }

            if (updated.count === 0) {
              throw new ConflictException(
                `Insufficient stock for ${item.product.name} (${item.variant?.name || 'selected variant'})`,
              );
            }
          } else {
            const currentProduct = await tx.product.findUnique({
              where: { id: item.productId },
              select: { stock: true, name: true },
            });
            const prevStock = currentProduct ? currentProduct.stock : 0;

            const updated = await tx.product.updateMany({
              where: {
                id: item.productId,
                stock: { gte: item.quantity },
              },
              data: {
                stock: { decrement: item.quantity },
              },
            });

            if (updated.count > 0) {
              stockChangeEvents.push({
                productId: item.productId,
                previousStock: prevStock,
                newStock: prevStock - item.quantity,
                productName: item.product.name,
              });
            }

            if (updated.count === 0) {
              throw new ConflictException(
                `Insufficient stock for ${item.product.name}`,
              );
            }
          }
        }

        // 2. Create the order (coins reserved atomically right after row creation
        //    so two concurrent checkouts can never spend the same coins).
        const createdOrder = await tx.order.create({
          data: {
            orderNumber,
            userId,
            addressId: dto.addressId,
            paymentMethod: dto.paymentMethod as any,
            paymentStatus: 'PENDING',
            // Hidden until the gateway confirms payment; COD stays visible.
            orderStatus: isOnlinePayment ? 'PENDING' : 'PLACED',
            subtotal,
            deliveryFee,
            codFee,
            gstPercentage: effectiveFees.gstPercentage,
            gstAmount: effectiveFees.gstAmount,
            extraFeeName: effectiveFees.extraFeeName,
            extraFeeAmount: effectiveFees.extraFeeAmount,
            grandTotal: grandTotalBeforeCoins,
            coinOrderAmountPaise: orderAmountPaise,
            idempotencyKey,
            deliveryInstructions: dto.deliveryInstructions,
            items: {
              create: orderItemDataList,
            },
          },
          include: { items: true },
        });

        // 2a. Reserve/commit Coupon atomically (row-locked) before KickCoins so
        //     mutual exclusion is enforced strictly server-side.
        let orderHasCoupon = Boolean(dto.hasActiveCoupon);
        let netOrderAmountPaise = rawOrderAmountPaise;
        let currentGrandTotalBeforeCoins = grandTotalBeforeCoins;
        if (this.couponsService) {
          const reservedCoupon = await this.couponsService.reserveCouponForOrder(tx, {
            userId,
            orderId: createdOrder.id,
            code: dto.couponCode && dto.couponCode.trim() ? dto.couponCode : undefined,
            skipAutoApply: Boolean(dto.skipAutoApply),
            orderAmountPaise: rawOrderAmountPaise,
            grandTotalBeforeCouponPaise: baseGrandTotalBeforeCouponPaise,
            commitImmediately: !isOnlinePayment,
            now: createdOrder.createdAt,
          });
          if (reservedCoupon && reservedCoupon.discountPaise > 0) {
            orderHasCoupon = true;
            netOrderAmountPaise = Math.max(0, rawOrderAmountPaise - reservedCoupon.discountPaise);
            const authoritativeFees = await this.computeFees(
              subtotal,
              dto.applyExtraFee ?? false,
              dto.paymentMethod,
              reservedCoupon.discountRupees,
            );
            currentGrandTotalBeforeCoins = authoritativeFees.grandTotal;
            const itemSplits = this.couponsService.allocateAcrossItems(
              createdOrder.items || orderItemDataList,
              reservedCoupon.discountPaise,
            );
            if (Array.isArray(createdOrder.items) && typeof tx.orderItem?.update === 'function') {
              for (let i = 0; i < createdOrder.items.length; i++) {
                await tx.orderItem.update({
                  where: { id: createdOrder.items[i].id },
                  data: { couponDiscountPaise: itemSplits[i] ?? 0 },
                });
              }
            }
            await tx.order.update({
              where: { id: createdOrder.id },
              data: {
                couponId: reservedCoupon.couponId,
                couponCode: reservedCoupon.code,
                couponType: reservedCoupon.type,
                couponValue: reservedCoupon.value,
                couponMaxDiscountPaise: reservedCoupon.maxDiscountPaise,
                couponDiscountPaise: reservedCoupon.discountPaise,
                couponOrderAmountPaise: rawOrderAmountPaise,
                gstPercentage: authoritativeFees.gstPercentage,
                gstAmount: authoritativeFees.gstAmount,
                deliveryFee: authoritativeFees.deliveryFee,
                codFee: authoritativeFees.codFee,
                extraFeeAmount: authoritativeFees.extraFeeAmount,
                grandTotal: currentGrandTotalBeforeCoins,
                coinOrderAmountPaise: netOrderAmountPaise,
              },
            });
            (createdOrder as any).couponId = reservedCoupon.couponId;
            (createdOrder as any).couponCode = reservedCoupon.code;
            (createdOrder as any).couponType = reservedCoupon.type;
            (createdOrder as any).couponValue = reservedCoupon.value;
            (createdOrder as any).couponMaxDiscountPaise = reservedCoupon.maxDiscountPaise;
            (createdOrder as any).couponDiscountPaise = reservedCoupon.discountPaise;
            (createdOrder as any).couponOrderAmountPaise = rawOrderAmountPaise;
            createdOrder.gstAmount = authoritativeFees.gstAmount;
            createdOrder.grandTotal = currentGrandTotalBeforeCoins;
            createdOrder.coinOrderAmountPaise = netOrderAmountPaise;
            appliedCouponSummary = {
              code: reservedCoupon.code,
              discountPaise: reservedCoupon.discountPaise,
              discountRupees: reservedCoupon.discountRupees,
              autoApplied: reservedCoupon.autoApplied,
            };
          }
        }

        // 2b. Reserve/commit KickCoins atomically using wallet row lock + FIFO lots
        if (dto.useKickCoins && this.kickCoinsService && !orderHasCoupon) {
          const reserved = await this.kickCoinsService.reserveCoinsForOrder(tx, {
            userId,
            orderId: createdOrder.id,
            orderAmountPaise: netOrderAmountPaise,
            grandTotalBeforeCoinsPaise: rupeesToPaise(currentGrandTotalBeforeCoins),
            hasActiveCoupon: orderHasCoupon,
            commitImmediately: !isOnlinePayment,
          });
          if (reserved.coinsUsed > 0) {
            const finalGrandTotal = roundCurrency(
              Math.max(1, currentGrandTotalBeforeCoins - reserved.discountPaise / 100),
            );
            await tx.order.update({
              where: { id: createdOrder.id },
              data: {
                coinsUsed: reserved.coinsUsed,
                coinDiscountPaise: reserved.discountPaise,
                grandTotal: finalGrandTotal,
              },
            });
            createdOrder.coinsUsed = reserved.coinsUsed;
            createdOrder.coinDiscountPaise = reserved.discountPaise;
            createdOrder.grandTotal = finalGrandTotal;
          }
        }

        // 2c. COD orders issue their scratch card immediately at placement.
        //     Online orders wait until PaymentsService.promoteOrderAfterPayment().
        if (!isOnlinePayment && this.kickCoinsService) {
          issuedScratchCard = await this.kickCoinsService.issueScratchCardForOrder(tx, {
            orderId: createdOrder.id,
            userId,
            orderAmountPaise: netOrderAmountPaise,
            orderCreatedAt: createdOrder.createdAt,
          });
        }

        // 3. Clear user cart — only for COD. For an online payment the cart is
        // kept until the payment is confirmed, so a cancelled/abandoned
        // Razorpay screen leaves the customer's cart intact to retry with.
        if (!isOnlinePayment && !isDirectBuyNow) {
          await tx.cartItem.deleteMany({ where: { userId } });
          // Clear Redis cart outside the transaction (fire-and-forget)
          this.cartService.clearCachedCart(userId).catch(() => {});

          // 4. Mark stock reservation fulfilled
          await tx.stockReservation.update({
            where: { id: reservation.id },
            data: { isFulfilled: true },
          });
        }

        return createdOrder;
      });

      // An online order is not "placed" yet: no notification, no shipment.
      // Both happen on payment confirmation.
      if (isOnlinePayment) {
        const payment = await this.prepareOnlinePayment(userId, order, dto);

        return {
          success: true,
          message: 'Order created. Complete payment to confirm.',
          orderId: order.id,
          orderNumber: order.orderNumber,
          status: order.orderStatus,
          grandTotal: order.grandTotal,
          couponCode: (order as any).couponCode ?? null,
          couponDiscount: ((order as any).couponDiscountPaise ?? 0) / 100,
          couponAutoApplied: Boolean((appliedCouponSummary as any)?.autoApplied),
          requiresPayment: true,
          payment,
        };
      }

      this.notificationsService.notifyOrderPlaced({
        orderId: order.id,
        orderNumber: order.orderNumber,
        userId: order.userId,
        grandTotal: order.grandTotal,
        paymentMethod: order.paymentMethod,
      });

      if (this.shippingService) {
        // Dispatch courier shipment booking in the background so customer order
        // confirmation is not stalled by external courier API latency or timeouts.
        try {
          void Promise.resolve(
            this.shippingService.createShipmentForOrder(order.id),
          ).catch((shippingErr: any) => {
            this.logger.error(
              `Automatic shipping workflow error for order ${order.orderNumber}: ${shippingErr?.message || shippingErr}`,
            );
          });
        } catch (shippingErr: any) {
          this.logger.error(
            `Automatic shipping workflow error for order ${order.orderNumber}: ${shippingErr?.message || shippingErr}`,
          );
        }
      }

      return {
        success: true,
        message: 'Order placed successfully',
        orderId: order.id,
        orderNumber: order.orderNumber,
        status: order.orderStatus,
        grandTotal: order.grandTotal,
        couponCode: (order as any).couponCode ?? null,
        couponDiscount: ((order as any).couponDiscountPaise ?? 0) / 100,
        couponAutoApplied: Boolean((appliedCouponSummary as any)?.autoApplied),
        coinsUsed: order.coinsUsed ?? 0,
        coinDiscount: (order.coinDiscountPaise ?? 0) / 100,
        ...(issuedScratchCard ? { scratchCard: issuedScratchCard } : {}),
      };
    } catch (error: any) {
      if (
        error?.code === 'P2002' ||
        (typeof error?.message === 'string' &&
          error.message.includes('Unique constraint failed on the fields: (`idempotencyKey`)'))
      ) {
        const concurrentOrder = await this.prisma.order.findUnique({
          where: { idempotencyKey },
        });
        if (concurrentOrder && concurrentOrder.userId === userId) {
          return {
            success: true,
            message: 'Order already placed (idempotent response)',
            orderId: concurrentOrder.id,
            orderNumber: concurrentOrder.orderNumber,
            status: concurrentOrder.orderStatus,
            grandTotal: concurrentOrder.grandTotal,
            ...(isOnlinePayment && concurrentOrder.orderStatus === 'PENDING'
              ? {
                  requiresPayment: true,
                  payment: await this.prepareOnlinePayment(
                    userId,
                    concurrentOrder,
                    dto,
                  ),
                }
              : {}),
          };
        }
      }
      throw error;
    } finally {
      // Release all acquired stock locks in parallel
      if (acquiredLocks.length > 0) {
        await Promise.allSettled(
          acquiredLocks.map((lockKey) => this.redis.releaseLock(lockKey, lockToken)),
        );
      }
    }
  }
}
