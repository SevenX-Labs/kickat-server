import { OrderStatusEnum, PaymentMethodEnum, PaymentStatusEnum } from '@prisma/client';

/**
 * Pure cancellation state & courier-collection rules shared by customer,
 * admin, webhook, tracking-sync, and retry code paths.
 *
 * No NestJS DI here so every module can import without circular dependencies.
 */

export type CancellationState =
  | 'PENDING_COURIER_CANCEL'
  | 'CANCELLATION_STARTED'
  | 'CANCELLED'
  | 'CLOSED_DELIVERED';

export type CourierCancelStatus =
  | 'NOT_REQUIRED'
  | 'PENDING'
  | 'CANCELLED'
  | 'RTO_REQUESTED'
  | 'FAILED'
  | 'MANUAL_REQUIRED';

export type CourierCancelOutcome =
  | 'CANCELLED'
  | 'RTO_REQUESTED'
  | 'ALREADY_PICKED_UP'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'UNSUPPORTED'
  | 'MANUAL_REQUIRED'
  | 'TRANSIENT_ERROR'
  | 'REJECTED';

export type CustomerCancellationStage =
  | 'PRE_COLLECTION'
  | 'IN_TRANSIT'
  | 'CANCELLATION_PENDING'
  | 'CANCELLATION_STARTED'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'RTO'
  | 'RETURNED'
  | 'CANCELLED';

export type CustomerCancellationMode = 'INSTANT' | 'START_CANCELLATION' | null;

export interface CancellationOrderSnapshot {
  id?: string;
  orderStatus: OrderStatusEnum;
  paymentMethod?: PaymentMethodEnum | string | null;
  paymentStatus?: PaymentStatusEnum | string | null;
  grandTotal?: number | null;
  trackingNumber?: string | null;
  shiprocketOrderId?: string | null;
  shiprocketShipmentId?: string | null;
  courierPartner?: string | null;
  shippingProvider?: string | null;
  cancellationState?: string | null;
  cancellationRequestedAt?: Date | string | null;
  cancellationActor?: string | null;
  cancellationRestock?: boolean | null;
  courierCancelStatus?: string | null;
  courierCancelAttempts?: number | null;
  courierCancelError?: string | null;
  courierCancelNextRetryAt?: Date | string | null;
  stockRestoredAt?: Date | string | null;
  cancelReason?: string | null;
  cancelReasonCode?: string | null;
  cancelReasonOther?: string | null;
  cancelledAt?: Date | string | null;
  rtoInitiatedAt?: Date | string | null;
  rtoDeliveredAt?: Date | string | null;
  rtoReason?: string | null;
}

export interface TrackingEventLike {
  rawStatus?: string | null;
  stage?: string | null;
  description?: string | null;
}

export const PRE_COLLECTION_STATUSES: OrderStatusEnum[] = [
  OrderStatusEnum.PENDING,
  OrderStatusEnum.PLACED,
  OrderStatusEnum.PROCESSING,
  OrderStatusEnum.PACKED,
];

export const COLLECTED_ORDER_STATUSES: OrderStatusEnum[] = [
  OrderStatusEnum.SHIPPED,
  OrderStatusEnum.OUT_FOR_DELIVERY,
  OrderStatusEnum.DELIVERED,
  OrderStatusEnum.RTO_INITIATED,
  OrderStatusEnum.RTO_IN_TRANSIT,
  OrderStatusEnum.RTO_DELIVERED,
  OrderStatusEnum.RETURN_INITIATED,
  OrderStatusEnum.RETURNED,
];

export const RTO_ORDER_STATUSES: OrderStatusEnum[] = [
  OrderStatusEnum.RTO_INITIATED,
  OrderStatusEnum.RTO_IN_TRANSIT,
  OrderStatusEnum.RTO_DELIVERED,
];

export const RETURN_ORDER_STATUSES: OrderStatusEnum[] = [
  OrderStatusEnum.RETURN_INITIATED,
  OrderStatusEnum.RETURNED,
];

export const BLOCK_SHIPMENT_BOOKING_CANCELLATION_STATES: string[] = [
  'PENDING_COURIER_CANCEL',
  'CANCELLATION_STARTED',
  'CANCELLED',
];

const COLLECTED_SCAN_STAGES = new Set([
  'SHIPPED',
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'RTO_INITIATED',
  'RTO_IN_TRANSIT',
  'RTO_DELIVERED',
]);

const COLLECTED_RAW_STATUS_PATTERNS = [
  /\bPICKED\s*UP\b/i,
  /\bPICKUP\s*DONE\b/i,
  /\bIN[\s_-]*TRANSIT\b/i,
  /\bREACHED\s+(AT\s+)?(HUB|DESTINATION)\b/i,
  /\bHANDOVER\s+TO\s+COURIER\b/i,
  /\bOUT\s+FOR\s+DELIVERY\b/i,
  /\bRTO\b/i,
];

const PRE_PICKUP_RAW_PATTERNS = [
  /\bAWB[\s_-]*ASSIGNED\b/i,
  /\bMANIFEST/i,
  /\bNOT\s*PICKED\b/i,
  /\bOUT\s+FOR\s+PICKUP\b/i,
  /\bPICKUP\s*(SCHEDULED|GENERATED|QUEUED|RESCHEDULED|FAILED)\b/i,
  /\bLABEL\s+GENERATED\b/i,
  /\bREADY\s+TO\s+SHIP\b/i,
  /\bORDER\s+PLACED\b/i,
  /\bPACKED\b/i,
];

export function formatInr(amount?: number | null): string {
  const num = Number(amount ?? 0);
  if (!Number.isFinite(num)) return '₹0';
  const hasPaise = Math.abs(num % 1) > 0.004;
  return `₹${num.toLocaleString('en-IN', {
    minimumFractionDigits: hasPaise ? 2 : 0,
    maximumFractionDigits: hasPaise ? 2 : 0,
  })}`;
}

export function isCodPayment(order: { paymentMethod?: string | null }): boolean {
  return String(order.paymentMethod || '').toUpperCase() === 'COD';
}

export function isPaidOnline(order: {
  paymentMethod?: string | null;
  paymentStatus?: string | null;
}): boolean {
  if (isCodPayment(order)) return false;
  const status = String(order.paymentStatus || '').toUpperCase();
  return (
    status === PaymentStatusEnum.COMPLETED ||
    status === PaymentStatusEnum.REFUND_INITIATED ||
    status === PaymentStatusEnum.REFUNDED
  );
}

/**
 * True when checkout / payment confirmation actually deducted stock.
 * Online orders at PENDING have not been promoted yet, so stock was NOT deducted.
 */
export function isStockDeductedForOrder(order: {
  orderStatus: OrderStatusEnum;
  paymentMethod?: string | null;
  paymentStatus?: string | null;
}): boolean {
  if (isCodPayment(order)) return true;
  if (order.orderStatus !== OrderStatusEnum.PENDING) return true;
  const status = String(order.paymentStatus || '').toUpperCase();
  return (
    status === PaymentStatusEnum.COMPLETED ||
    status === PaymentStatusEnum.REFUND_INITIATED ||
    status === PaymentStatusEnum.REFUNDED
  );
}

export function hasCourierBooking(order: {
  trackingNumber?: string | null;
  shiprocketOrderId?: string | null;
  shiprocketShipmentId?: string | null;
}): boolean {
  return Boolean(
    (order.shiprocketShipmentId && order.shiprocketShipmentId.trim()) ||
      (order.shiprocketOrderId && order.shiprocketOrderId.trim()) ||
      (order.trackingNumber && order.trackingNumber.trim()),
  );
}

export function hasDeliveredScan(
  order: { orderStatus: OrderStatusEnum },
  events: TrackingEventLike[] = [],
): boolean {
  if (order.orderStatus === OrderStatusEnum.DELIVERED) return true;
  return events.some((e) => {
    const stage = String(e.stage || '').toUpperCase();
    const raw = String(e.rawStatus || '').toUpperCase();
    if (stage === 'DELIVERED') return true;
    return (
      /\bDELIVERED\b/.test(raw) &&
      !/\bUNDELIVERED\b/.test(raw) &&
      !/\bRTO\b/.test(raw) &&
      !/\bOUT\s+FOR\b/.test(raw)
    );
  });
}

export function hasRtoDeliveredScan(
  order: { orderStatus: OrderStatusEnum },
  events: TrackingEventLike[] = [],
): boolean {
  if (order.orderStatus === OrderStatusEnum.RTO_DELIVERED) return true;
  return events.some((e) => {
    const stage = String(e.stage || '').toUpperCase();
    const raw = String(e.rawStatus || '').toUpperCase();
    return stage === 'RTO_DELIVERED' || /\bRTO[\s_-]*DELIVERED\b/.test(raw);
  });
}

export function hasOutForDeliveryScan(
  order: { orderStatus: OrderStatusEnum },
  events: TrackingEventLike[] = [],
): boolean {
  if (order.orderStatus === OrderStatusEnum.OUT_FOR_DELIVERY) return true;
  return events.some((e) => {
    const stage = String(e.stage || '').toUpperCase();
    const raw = String(e.rawStatus || '').toUpperCase();
    if (stage === 'OUT_FOR_DELIVERY') return true;
    return (
      /\bOUT\s+FOR\s+DELIVERY\b/.test(raw) && !/\bRTO\b/.test(raw)
    );
  });
}

/**
 * Determines whether the courier has physically collected the parcel.
 * A tracking number / AWB / manifested / pickup-scheduled scan NEVER counts as collected.
 */
export function hasCourierCollected(
  order: { orderStatus: OrderStatusEnum },
  events: TrackingEventLike[] = [],
): boolean {
  if (COLLECTED_ORDER_STATUSES.includes(order.orderStatus)) return true;

  return events.some((e) => {
    const stage = String(e.stage || '').toUpperCase();
    const raw = String(e.rawStatus || '').trim();
    if (raw && PRE_PICKUP_RAW_PATTERNS.some((re) => re.test(raw))) {
      return false;
    }
    if (COLLECTED_SCAN_STAGES.has(stage)) return true;
    if (raw && COLLECTED_RAW_STATUS_PATTERNS.some((re) => re.test(raw))) {
      return true;
    }
    if (/^DISPATCHED$/i.test(raw) && stage !== 'PACKED') return true;
    return false;
  });
}

export function isCancellationBlockingFulfillment(order: {
  orderStatus: OrderStatusEnum;
  cancellationState?: string | null;
}): boolean {
  if (order.orderStatus === OrderStatusEnum.CANCELLED) return true;
  return BLOCK_SHIPMENT_BOOKING_CANCELLATION_STATES.includes(
    String(order.cancellationState || ''),
  );
}

export function buildCancellationStartedMessage(order: {
  paymentMethod?: string | null;
  paymentStatus?: string | null;
  grandTotal?: number | null;
}): string {
  if (isPaidOnline(order)) {
    return `Cancellation started. Your refund of ${formatInr(order.grandTotal)} will begin when the parcel returns to us. If the courier still comes, please refuse it.`;
  }
  return 'Cancellation started. No online refund is needed for Cash on Delivery. If the courier still comes, please refuse it.';
}

export function buildCancellationPendingMessage(order: {
  paymentMethod?: string | null;
  paymentStatus?: string | null;
}): string {
  if (isPaidOnline(order)) {
    return 'Cancellation is being processed. We are confirming with the courier before completing your cancellation and refund.';
  }
  return 'Cancellation is being processed. We are confirming with the courier before completing your cancellation.';
}

export function buildOutForDeliveryMessage(order: {
  paymentMethod?: string | null;
  paymentStatus?: string | null;
  grandTotal?: number | null;
}): string {
  const base = 'Your order is out for delivery. You can refuse it at the door.';
  if (isPaidOnline(order)) {
    return `${base} Online payments are refunded after the parcel returns to us.`;
  }
  return base;
}

export function buildInstantCancelledMessage(order: {
  paymentMethod?: string | null;
  paymentStatus?: string | null;
  grandTotal?: number | null;
}): string {
  if (isPaidOnline(order)) {
    return `Order cancelled. Your refund of ${formatInr(order.grandTotal)} will be initiated to your original payment method. No cancellation fee applies.`;
  }
  return 'Order cancelled. No cancellation fee applies and no online refund is needed.';
}

export interface CustomerCancellationEvaluation {
  cancellable: boolean;
  cancellationStage: CustomerCancellationStage;
  cancellationMode: CustomerCancellationMode;
  cancellationBlockedReason: string | null;
  cancellationInfoMessage: string | null;
  cancellationMessage: string | null;
}

/**
 * Single source of truth for customer-facing cancellation UI & API gating.
 */
export function evaluateCustomerCancellation(
  order: CancellationOrderSnapshot,
  events: TrackingEventLike[] = [],
): CustomerCancellationEvaluation {
  const state = String(order.cancellationState || '').toUpperCase();
  const status = order.orderStatus;
  const amount = formatInr(order.grandTotal);
  const paidOnline = isPaidOnline(order);

  if (status === OrderStatusEnum.CANCELLED) {
    return {
      cancellable: false,
      cancellationStage: 'CANCELLED',
      cancellationMode: null,
      cancellationBlockedReason: 'This order has already been cancelled.',
      cancellationInfoMessage: null,
      cancellationMessage: buildInstantCancelledMessage(order),
    };
  }

  if (state === 'PENDING_COURIER_CANCEL') {
    const msg = buildCancellationPendingMessage(order);
    return {
      cancellable: false,
      cancellationStage: 'CANCELLATION_PENDING',
      cancellationMode: null,
      cancellationBlockedReason: msg,
      cancellationInfoMessage: null,
      cancellationMessage: msg,
    };
  }

  if (RTO_ORDER_STATUSES.includes(status)) {
    const msg =
      status === OrderStatusEnum.RTO_DELIVERED
        ? paidOnline
          ? `This parcel has returned to our warehouse.${order.paymentStatus === PaymentStatusEnum.REFUNDED ? ` Your refund of ${amount} is complete.` : ` Your refund of ${amount} will be processed to your original payment method.`}`
          : 'This parcel has returned to our warehouse. No online refund is needed for Cash on Delivery.'
        : state === 'CANCELLATION_STARTED'
          ? buildCancellationStartedMessage(order)
          : 'This shipment is being returned to our warehouse and cannot be cancelled.';
    return {
      cancellable: false,
      cancellationStage: 'RTO',
      cancellationMode: null,
      cancellationBlockedReason: msg,
      cancellationInfoMessage: null,
      cancellationMessage: msg,
    };
  }

  if (RETURN_ORDER_STATUSES.includes(status)) {
    const msg = 'This order is in the returns process and cannot be cancelled.';
    return {
      cancellable: false,
      cancellationStage: 'RETURNED',
      cancellationMode: null,
      cancellationBlockedReason: msg,
      cancellationInfoMessage: null,
      cancellationMessage: null,
    };
  }

  if (hasDeliveredScan(order, events)) {
    const closedNote =
      state === 'CLOSED_DELIVERED'
        ? 'Your cancellation request was closed because the parcel was delivered. You can request a return within the return window.'
        : 'This order has been delivered. You can request a return instead within the return window.';
    return {
      cancellable: false,
      cancellationStage: 'DELIVERED',
      cancellationMode: null,
      cancellationBlockedReason: closedNote,
      cancellationInfoMessage: null,
      cancellationMessage: state === 'CLOSED_DELIVERED' ? closedNote : null,
    };
  }

  if (state === 'CANCELLATION_STARTED') {
    const msg = buildCancellationStartedMessage(order);
    return {
      cancellable: false,
      cancellationStage: 'CANCELLATION_STARTED',
      cancellationMode: null,
      cancellationBlockedReason: msg,
      cancellationInfoMessage: null,
      cancellationMessage: msg,
    };
  }

  if (hasOutForDeliveryScan(order, events)) {
    return {
      cancellable: false,
      cancellationStage: 'OUT_FOR_DELIVERY',
      cancellationMode: null,
      cancellationBlockedReason: buildOutForDeliveryMessage(order),
      cancellationInfoMessage: null,
      cancellationMessage: null,
    };
  }

  if (status === OrderStatusEnum.SHIPPED || hasCourierCollected(order, events)) {
    return {
      cancellable: true,
      cancellationStage: 'IN_TRANSIT',
      cancellationMode: 'START_CANCELLATION',
      cancellationBlockedReason: null,
      cancellationInfoMessage: paidOnline
        ? `The courier has already picked up your parcel. Cancelling starts a return request with the courier with no cancellation fee. Your refund of ${amount} will begin when the parcel returns to us. If the courier still comes, please refuse it.`
        : 'The courier has already picked up your parcel. Cancelling starts a return request with the courier with no cancellation fee. No online refund is needed for Cash on Delivery. If the courier still comes, please refuse it.',
      cancellationMessage: null,
    };
  }

  if (PRE_COLLECTION_STATUSES.includes(status)) {
    return {
      cancellable: true,
      cancellationStage: 'PRE_COLLECTION',
      cancellationMode: 'INSTANT',
      cancellationBlockedReason: null,
      cancellationInfoMessage: paidOnline
        ? `Your order has not been picked up yet. It will be cancelled with no cancellation fee, and your refund of ${amount} will be initiated once the courier confirms.`
        : 'Your order has not been picked up yet. It will be cancelled with no cancellation fee and no payment will be charged.',
      cancellationMessage: null,
    };
  }

  return {
    cancellable: false,
    cancellationStage: 'CANCELLED',
    cancellationMode: null,
    cancellationBlockedReason: 'This order can no longer be cancelled.',
    cancellationInfoMessage: null,
    cancellationMessage: null,
  };
}

/**
 * Exponential backoff for courier-cancel retries: 1m, 5m, 15m, 30m, 60m.
 */
export function computeNextCourierCancelRetry(attempts: number, now = new Date()): Date {
  const scheduleMinutes = [1, 5, 15, 30, 60];
  const idx = Math.min(Math.max(0, attempts - 1), scheduleMinutes.length - 1);
  return new Date(now.getTime() + scheduleMinutes[idx] * 60 * 1000);
}

/**
 * Restores exactly what checkout deducted — variant stock ONLY when variantId
 * is set, otherwise product stock ONLY — guarded atomically by
 * `orders.stockRestoredAt IS NULL` so no combination of webhooks, polls,
 * customer cancels, admin cancels, or QC passes can ever restore stock twice.
 */
export async function restoreOrderStockOnce(
  tx: any,
  orderId: string,
  items: Array<{
    productId: string;
    variantId?: string | null;
    quantity: number;
  }>,
  options?: { now?: Date; restock?: boolean },
): Promise<{
  restored: boolean;
  events: Array<{
    productId: string;
    variantId?: string | null;
    previousStock: number;
    newStock: number;
  }>;
}> {
  if (options?.restock === false) {
    return { restored: false, events: [] };
  }

  const now = options?.now ?? new Date();
  const claim = await tx.order.updateMany({
    where: { id: orderId, stockRestoredAt: null },
    data: { stockRestoredAt: now },
  });

  if (claim.count === 0) {
    return { restored: false, events: [] };
  }

  const events: Array<{
    productId: string;
    variantId?: string | null;
    previousStock: number;
    newStock: number;
  }> = [];

  for (const item of items) {
    if (!item || !item.quantity || item.quantity <= 0) continue;
    if (item.variantId) {
      const curVariant =
        typeof tx.productVariant?.findUnique === 'function'
          ? await tx.productVariant.findUnique({
              where: { id: item.variantId },
              select: { stock: true },
            })
          : null;
      const previousStock = curVariant?.stock ?? 0;
      await tx.productVariant.update({
        where: { id: item.variantId },
        data: { stock: { increment: item.quantity } },
      });
      events.push({
        productId: item.productId,
        variantId: item.variantId,
        previousStock,
        newStock: previousStock + item.quantity,
      });
    } else {
      const curProduct =
        typeof tx.product?.findUnique === 'function'
          ? await tx.product.findUnique({
              where: { id: item.productId },
              select: { stock: true },
            })
          : null;
      const previousStock = curProduct?.stock ?? 0;
      await tx.product.update({
        where: { id: item.productId },
        data: { stock: { increment: item.quantity } },
      });
      events.push({
        productId: item.productId,
        previousStock,
        newStock: previousStock + item.quantity,
      });
    }
  }

  return { restored: true, events };
}

/**
 * Classifies a courier error/remark string into a structured outcome.
 */
export function classifyCourierCancelError(
  message: string,
  options?: { isNetworkOrTimeout?: boolean; httpStatus?: number },
): CourierCancelOutcome {
  if (
    options?.isNetworkOrTimeout ||
    (options?.httpStatus && (options.httpStatus >= 500 || options.httpStatus === 429)) ||
    /timeout|timed out|could not reach|network|econn|etimedout|502|503|504|429/i.test(
      message,
    )
  ) {
    return 'TRANSIENT_ERROR';
  }
  if (/\bdelivered\b/i.test(message) && !/\bundelivered\b/i.test(message) && !/\bout\s+for\b/i.test(message)) {
    return 'DELIVERED';
  }
  if (/\bout[\s_-]*for[\s_-]*delivery\b/i.test(message) || /\bdispatched\b/i.test(message)) {
    return 'OUT_FOR_DELIVERY';
  }
  if (/\b(picked[\s_-]*up|pickup[\s_-]*complete|in[\s_-]*transit|already[\s_-]*in[\s_-]*transit|cannot[\s_-]*cancel)\b/i.test(message)) {
    return 'ALREADY_PICKED_UP';
  }
  return 'REJECTED';
}
