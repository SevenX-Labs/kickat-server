import { ConflictException, Logger } from '@nestjs/common';
import { OrderStatusEnum, PaymentMethodEnum, PaymentStatusEnum } from '@prisma/client';
import {
  buildCancellationPendingMessage,
  buildCancellationStartedMessage,
  buildOutForDeliveryMessage,
  classifyCourierCancelError,
  computeNextCourierCancelRetry,
  evaluateCustomerCancellation,
  hasCourierCollected,
  isCancellationBlockingFulfillment,
  isStockDeductedForOrder,
  restoreOrderStockOnce,
} from './order-cancellation.util';
import { executeOrderCancellation } from './order-cancellation-flow.util';
import { DelhiveryProvider } from '../admin/shipping/providers/delhivery.provider';
import { EkartProvider } from '../admin/shipping/providers/ekart.provider';
import { EkartWebhookService } from '../admin/shipping/ekart-webhook.service';
import { DelhiveryWebhookService } from '../admin/shipping/delhivery-webhook.service';
import { ShippingService } from '../admin/shipping/shipping.service';
import { PickupSchedulerService } from '../admin/shipping/pickup-scheduler.service';
import { OrdersService as AdminOrdersService } from '../admin/orders/orders.service';
import { OrdersService as CustomerOrdersService } from './orders.service';

/**
 * In-memory stateful fake Prisma mimicking real PostgreSQL atomic updateMany
 * semantics so races (double click, customer + admin, duplicate webhooks,
 * pickup/OFD during cancel) are exercised against real state transitions.
 */
function createInMemoryDb(initialOrder: any, opts?: { events?: any[]; productStock?: number; variantStock?: number }) {
  const order = {
    cancellationState: null,
    cancellationRequestedAt: null,
    cancellationActor: null,
    cancellationRestock: true,
    courierCancelStatus: null,
    courierCancelAttempts: 0,
    courierCancelError: null,
    courierCancelNextRetryAt: null,
    stockRestoredAt: null,
    rtoInitiatedAt: null,
    rtoDeliveredAt: null,
    cancelledAt: null,
    deliveryDate: null,
    ...initialOrder,
    items: (initialOrder.items || []).map((i: any) => ({ ...i })),
  };
  const products = new Map<string, { id: string; stock: number }>([
    ['prod-1', { id: 'prod-1', stock: opts?.productStock ?? 10 }],
  ]);
  const variants = new Map<string, { id: string; stock: number }>([
    ['var-1', { id: 'var-1', stock: opts?.variantStock ?? 5 }],
  ]);
  const trackingEvents: any[] = [...(opts?.events || [])];
  const webhookLogs = new Set<string>();
  const refundAudits: any[] = [];
  const matchesWhere = (row: any, where: any): boolean => {
    if (!where) return true;
    for (const [k, v] of Object.entries(where)) {
      if (k === 'OR') {
        if (!(v as any[]).some((cond) => matchesWhere(row, cond))) return false;
      } else if (k === 'AND') {
        if (!(v as any[]).every((cond) => matchesWhere(row, cond))) return false;
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        const op = v as any;
        if ('in' in op && !op.in.includes(row[k])) return false;
        if ('notIn' in op && op.notIn.includes(row[k])) return false;
        if ('not' in op && row[k] === op.not) return false;
        if ('lt' in op && !(row[k] != null && new Date(row[k]) < new Date(op.lt))) return false;
      } else if (v === null) {
        if (row[k] !== null && row[k] !== undefined) return false;
      } else if (row[k] !== v) {
        return false;
      }
    }
    return true;
  };
  const applyData = (row: any, data: any) => {
    for (const [k, v] of Object.entries(data || {})) {
      if (v && typeof v === 'object' && 'increment' in (v as any)) {
        row[k] = (row[k] ?? 0) + (v as any).increment;
      } else if (v !== undefined) {
        row[k] = v;
      }
    }
  };
  const prisma: any = {
    order: {
      findUnique: jest.fn(async ({ where }: any) => (where.id === order.id ? { ...order, items: order.items } : null)),
      findFirst: jest.fn(async ({ where }: any) => {
        if (where.id && where.id !== order.id) return null;
        if (where.orderNumber && where.orderNumber !== order.orderNumber) return null;
        if (where.OR && !where.OR.some((c: any) => c.id === order.id || c.orderNumber === order.orderNumber || (c.trackingNumber && c.trackingNumber === order.trackingNumber) || (c.shiprocketShipmentId && c.shiprocketShipmentId === order.shiprocketShipmentId))) {
          return null;
        }
        return { ...order, items: order.items, user: { id: order.userId, name: 'Test User', email: 't@example.com', phone: '9876543210' }, address: { houseFlat: '12A', buildingStreet: 'MG Road', city: 'Mumbai', state: 'MH', pincode: '400001' }, payments: [], returns: [], refundAudits };
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        if (!matchesWhere(order, where)) return { count: 0 };
        applyData(order, data);
        return { count: 1 };
      }),
      update: jest.fn(async ({ where, data }: any) => {
        if (where.id !== order.id) throw new Error('Order not found');
        applyData(order, data);
        return { ...order, items: order.items };
      }),
      findMany: jest.fn(async ({ where }: any) => (matchesWhere(order, where) ? [{ ...order, items: order.items }] : [])),
      count: jest.fn(async ({ where }: any) => (matchesWhere(order, where) ? 1 : 0)),
    },
    orderItem: {
      findMany: jest.fn(async () => order.items),
    },
    orderTrackingEvent: {
      findMany: jest.fn(async () => [...trackingEvents]),
    },
    orderReturn: {
      findFirst: jest.fn(async () => null),
      findUnique: jest.fn(async () => null),
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
    product: {
      findUnique: jest.fn(async ({ where }: any) => products.get(where.id) || null),
      findMany: jest.fn(async () => [...products.values()]),
      update: jest.fn(async ({ where, data }: any) => {
        const p = products.get(where.id)!;
        applyData(p, data);
        return { ...p };
      }),
    },
    productVariant: {
      findUnique: jest.fn(async ({ where }: any) => variants.get(where.id) || null),
      findMany: jest.fn(async () => [...variants.values()]),
      update: jest.fn(async ({ where, data }: any) => {
        const v = variants.get(where.id)!;
        applyData(v, data);
        return { ...v };
      }),
    },
    payment: {
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    refundAudit: {
      findFirst: jest.fn(async ({ where }: any) =>
        refundAudits.find((a) => matchesWhere(a, where)) || null,
      ),
      findMany: jest.fn(async () => [...refundAudits]),
    },
    webhookLog: {
      findUnique: jest.fn(async ({ where }: any) => (webhookLogs.has(where.eventId) ? { eventId: where.eventId } : null)),
      create: jest.fn(async ({ data }: any) => {
        if (webhookLogs.has(data.eventId)) {
          const e: any = new Error('Unique violation');
          e.code = 'P2002';
          throw e;
        }
        webhookLogs.add(data.eventId);
        return data;
      }),
    },
    $transaction: jest.fn(async (fn: any) => fn(prisma)),
  };
  return { prisma, order, products, variants, trackingEvents, refundAudits, webhookLogs };
}

function makeFakeOrder(overrides: Partial<any> = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    orderNumber: 'ORD-TEST-1',
    userId: 'user-1',
    orderStatus: OrderStatusEnum.PACKED,
    paymentMethod: PaymentMethodEnum.UPI,
    paymentStatus: PaymentStatusEnum.COMPLETED,
    grandTotal: 599,
    subtotal: 599,
    deliveryFee: 0,
    trackingNumber: 'AWB123456',
    shiprocketShipmentId: 'AWB123456',
    shiprocketOrderId: 'ORD-TEST-1',
    courierPartner: 'Delhivery',
    shippingProvider: 'DELHIVERY',
    items: [
      { id: 'item-1', orderId: '11111111-1111-4111-8111-111111111111', productId: 'prod-1', variantId: 'var-1', quantity: 2, productName: 'Dog Collar', variantName: 'Medium', price: 299.5, totalPrice: 599 },
    ],
    ...overrides,
  };
}

describe('Order cancellation workflow (all stages, couriers, payments, races & stock)', () => {
  const logger = new Logger('CancellationSpec');
  const notifications: any = {
    notifyOrderStatusChange: jest.fn(),
    notifyRefundStatus: jest.fn(),
    notifyReturnStatus: jest.fn(),
    alertAdmins: jest.fn(),
  };

  beforeEach(() => jest.clearAllMocks());

  describe('Stage eligibility (evaluateCustomerCancellation)', () => {
    it.each([
      OrderStatusEnum.PENDING,
      OrderStatusEnum.PLACED,
      OrderStatusEnum.PROCESSING,
      OrderStatusEnum.PACKED,
    ])('allows cancelling %s even when trackingNumber / AWB is assigned', (status) => {
      const ev = evaluateCustomerCancellation(
        makeFakeOrder({ orderStatus: status, trackingNumber: 'AWB-999' }),
        [{ rawStatus: 'MANIFESTED', stage: 'PACKED' }],
      );
      expect(ev.cancellable).toBe(true);
      expect(ev.cancellationStage).toBe('PRE_COLLECTION');
      expect(ev.cancellationMode).toBe('INSTANT');
      expect(ev.cancellationInfoMessage).toMatch(/no cancellation fee/i);
    });

    it('treats SHIPPED (collected) as cancellable with START_CANCELLATION and refund-after-return copy', () => {
      const online = evaluateCustomerCancellation(
        makeFakeOrder({ orderStatus: OrderStatusEnum.SHIPPED, grandTotal: 750 }),
        [{ rawStatus: 'IN TRANSIT', stage: 'IN_TRANSIT' }],
      );
      expect(online.cancellable).toBe(true);
      expect(online.cancellationMode).toBe('START_CANCELLATION');
      expect(online.cancellationInfoMessage).toContain('₹750');
      expect(online.cancellationInfoMessage).toMatch(/returns to us/i);

      const cod = evaluateCustomerCancellation(
        makeFakeOrder({ orderStatus: OrderStatusEnum.SHIPPED, paymentMethod: PaymentMethodEnum.COD, paymentStatus: PaymentStatusEnum.PENDING }),
      );
      expect(cod.cancellable).toBe(true);
      expect(cod.cancellationInfoMessage).toMatch(/Cash on Delivery/i);
      expect(cod.cancellationInfoMessage).not.toMatch(/refund of ₹/i);
    });

    it('blocks OUT_FOR_DELIVERY with exact doorstep refusal copy', () => {
      const ev = evaluateCustomerCancellation(
        makeFakeOrder({ orderStatus: OrderStatusEnum.OUT_FOR_DELIVERY }),
      );
      expect(ev.cancellable).toBe(false);
      expect(ev.cancellationStage).toBe('OUT_FOR_DELIVERY');
      expect(ev.cancellationBlockedReason).toContain(
        'Your order is out for delivery. You can refuse it at the door.',
      );
      expect(ev.cancellationBlockedReason).toMatch(/refunded after the parcel returns/i);
    });

    it.each([
      OrderStatusEnum.DELIVERED,
      OrderStatusEnum.RTO_INITIATED,
      OrderStatusEnum.RTO_IN_TRANSIT,
      OrderStatusEnum.RTO_DELIVERED,
      OrderStatusEnum.RETURN_INITIATED,
      OrderStatusEnum.RETURNED,
      OrderStatusEnum.CANCELLED,
    ])('blocks cancel button on %s', (status) => {
      const ev = evaluateCustomerCancellation(makeFakeOrder({ orderStatus: status }));
      expect(ev.cancellable).toBe(false);
    });

    it('ignores tracking number / pickup-scheduled scans when detecting collection', () => {
      expect(
        hasCourierCollected(
          { orderStatus: OrderStatusEnum.PACKED },
          [
            { rawStatus: 'AWB_ASSIGNED', stage: 'PACKED' },
            { rawStatus: 'MANIFESTED', stage: 'PACKED' },
            { rawStatus: 'PICKUP SCHEDULED', stage: 'PACKED' },
            { rawStatus: 'OUT FOR PICKUP', stage: 'PACKED' },
          ],
        ),
      ).toBe(false);
      expect(
        hasCourierCollected(
          { orderStatus: OrderStatusEnum.PACKED },
          [{ rawStatus: 'PICKED UP', stage: 'SHIPPED' }],
        ),
      ).toBe(true);
    });
  });

  describe('Pre-collection cancellation (COD & online, Delhivery & Ekart)', () => {
    it.each([
      ['DELHIVERY', PaymentMethodEnum.UPI, PaymentStatusEnum.COMPLETED, true],
      ['DELHIVERY', PaymentMethodEnum.COD, PaymentStatusEnum.PENDING, false],
      ['EKART', PaymentMethodEnum.UPI, PaymentStatusEnum.COMPLETED, true],
      ['EKART', PaymentMethodEnum.COD, PaymentStatusEnum.PENDING, false],
    ])('PACKED with %s + %s: cancels courier FIRST, then cancels, restores ONLY variant stock once, and refunds only online', async (providerName, paymentMethod, paymentStatus, shouldRefund) => {
      const db = createInMemoryDb(
        makeFakeOrder({
          orderStatus: OrderStatusEnum.PACKED,
          paymentMethod,
          paymentStatus,
          courierPartner: providerName === 'DELHIVERY' ? 'Delhivery' : 'Ekart',
          shippingProvider: providerName,
        }),
        { productStock: 10, variantStock: 5 },
      );
      const callOrder: string[] = [];
      const shipping: any = {
        getProviderForShipment: () => ({
          providerName,
          getShipmentTrackingByAwb: jest.fn(async () => ({ activities: [], currentStatus: 'MANIFESTED' })),
        }),
        cancelShipmentForOrder: jest.fn(async () => {
          callOrder.push('courier_cancel');
          expect(db.order.orderStatus).toBe(OrderStatusEnum.PACKED);
          expect(db.variants.get('var-1')!.stock).toBe(5);
          return { success: true, cancelOutcome: 'CANCELLED', message: 'Cancelled at courier' };
        }),
      };
      const payments: any = {
        initiateRefundForOrder: jest.fn(async () => {
          callOrder.push('refund');
          return { refundInitiated: true, amount: 599, providerRefundId: 'rfnd_1', message: 'Refund initiated' };
        }),
      };

      const res = await executeOrderCancellation(
        { prisma: db.prisma, logger, shippingService: shipping, paymentsService: payments, notificationsService: notifications },
        { order: db.order, actor: 'CUSTOMER', userId: 'user-1', reasonLabel: 'Changed my mind', reasonCode: 'changed_mind' },
      );

      expect(res.success).toBe(true);
      expect(res.status).toBe(OrderStatusEnum.CANCELLED);
      expect(callOrder[0]).toBe('courier_cancel');
      expect(db.order.orderStatus).toBe(OrderStatusEnum.CANCELLED);
      expect(db.order.stockRestoredAt).toBeTruthy();
      // STOCK BUG CHECK: ONLY variant incremented (5 -> 7); product untouched (10)!
      expect(db.variants.get('var-1')!.stock).toBe(7);
      expect(db.products.get('prod-1')!.stock).toBe(10);
      if (shouldRefund) {
        expect(callOrder).toEqual(['courier_cancel', 'refund']);
        expect(payments.initiateRefundForOrder).toHaveBeenCalledTimes(1);
      } else {
        expect(payments.initiateRefundForOrder).not.toHaveBeenCalled();
      }
    });

    it('does NOT restore stock when cancelling an unpaid PENDING online order', async () => {
      const db = createInMemoryDb(
        makeFakeOrder({
          orderStatus: OrderStatusEnum.PENDING,
          paymentMethod: PaymentMethodEnum.UPI,
          paymentStatus: PaymentStatusEnum.PENDING,
          trackingNumber: null,
          shiprocketShipmentId: null,
          shiprocketOrderId: null,
        }),
        { productStock: 10, variantStock: 5 },
      );
      expect(isStockDeductedForOrder(db.order)).toBe(false);
      await executeOrderCancellation(
        { prisma: db.prisma, logger, notificationsService: notifications },
        { order: db.order, actor: 'CUSTOMER', userId: 'user-1', reasonLabel: 'Changed mind', reasonCode: 'changed_mind' },
      );
      expect(db.order.orderStatus).toBe(OrderStatusEnum.CANCELLED);
      expect(db.variants.get('var-1')!.stock).toBe(5);
      expect(db.products.get('prod-1')!.stock).toBe(10);
    });

    it('courier timeout / failure: does NOT cancel, restock, or refund; saves PENDING_COURIER_CANCEL for safe retry', async () => {
      const db = createInMemoryDb(makeFakeOrder({ orderStatus: OrderStatusEnum.PACKED }));
      const shipping: any = {
        getProviderForShipment: () => ({
          providerName: 'DELHIVERY',
          getShipmentTrackingByAwb: jest.fn(async () => {
            throw new Error('Request timed out');
          }),
        }),
        cancelShipmentForOrder: jest.fn(async () => ({
          success: false,
          cancelOutcome: 'TRANSIENT_ERROR',
          message: 'Could not reach Delhivery: timeout',
        })),
      };
      const payments: any = { initiateRefundForOrder: jest.fn() };

      const res = await executeOrderCancellation(
        { prisma: db.prisma, logger, shippingService: shipping, paymentsService: payments, notificationsService: notifications },
        { order: db.order, actor: 'CUSTOMER', userId: 'user-1', reasonLabel: 'Changed mind', reasonCode: 'changed_mind' },
      );

      expect(res.pending).toBe(true);
      expect(res.cancellationState).toBe('PENDING_COURIER_CANCEL');
      expect(db.order.orderStatus).toBe(OrderStatusEnum.PACKED);
      expect(db.order.courierCancelStatus).toBe('FAILED');
      expect(db.order.courierCancelAttempts).toBe(1);
      expect(db.order.courierCancelNextRetryAt).toBeTruthy();
      expect(db.variants.get('var-1')!.stock).toBe(5);
      expect(payments.initiateRefundForOrder).not.toHaveBeenCalled();
      expect(res.message).toBe(buildCancellationPendingMessage(db.order));
    });
  });

  describe('SHIPPED (collected) cancellation, Delhivery & Ekart', () => {
    it('online SHIPPED Delhivery: sets CANCELLATION_STARTED, asks Delhivery to recall, NO refund/restock until RTO_DELIVERED', async () => {
      const db = createInMemoryDb(
        makeFakeOrder({ orderStatus: OrderStatusEnum.SHIPPED, grandTotal: 599 }),
        { events: [{ rawStatus: 'IN TRANSIT', stage: 'IN_TRANSIT' }] },
      );
      const shipping: any = {
        getProviderForShipment: () => ({
          providerName: 'DELHIVERY',
          getShipmentTrackingByAwb: jest.fn(async () => ({ activities: [{ date: '2026-12-30T10:00:00Z', 'sr-status-label': 'IN TRANSIT' }] })),
        }),
        cancelShipmentForOrder: jest.fn(async () => ({
          success: true,
          cancelOutcome: 'RTO_REQUESTED',
          message: 'Delhivery recall / RTO requested',
        })),
      };
      const payments: any = { initiateRefundForOrder: jest.fn() };

      const res = await executeOrderCancellation(
        { prisma: db.prisma, logger, shippingService: shipping, paymentsService: payments, notificationsService: notifications },
        { order: db.order, actor: 'CUSTOMER', userId: 'user-1', reasonLabel: 'Changed mind', reasonCode: 'changed_mind' },
      );

      expect(res.cancellationStarted).toBe(true);
      expect(res.cancellationState).toBe('CANCELLATION_STARTED');
      expect(res.message).toBe(
        'Cancellation started. Your refund of ₹599 will begin when the parcel returns to us. If the courier still comes, please refuse it.',
      );
      expect(shipping.cancelShipmentForOrder).toHaveBeenCalledWith(db.order.id, { collected: true });
      expect(db.order.courierCancelStatus).toBe('RTO_REQUESTED');
      expect(db.order.orderStatus).toBe(OrderStatusEnum.SHIPPED);
      expect(db.variants.get('var-1')!.stock).toBe(5);
      expect(payments.initiateRefundForOrder).not.toHaveBeenCalled();

      // Now RTO_DELIVERED webhook arrives TWICE (duplicate webhook test):
      const webhook = new EkartWebhookService(db.prisma, { get: () => '' } as any, notifications, undefined, payments);
      await webhook.processPayload({ tracking_id: 'AWB123456', status: 'RTO DELIVERED', ctime: 1798700000000 });
      await webhook.processPayload({ tracking_id: 'AWB123456', status: 'RTO DELIVERED', ctime: 1798700000000 });
      // Even a third call with a DIFFERENT eventId cannot restore stock twice!
      await webhook.handleRtoDelivered(db.order);

      expect(db.order.orderStatus).toBe(OrderStatusEnum.RTO_DELIVERED);
      expect(db.order.cancellationState).toBe('CANCELLED');
      expect(db.variants.get('var-1')!.stock).toBe(7); // ONLY variant, ONLY once!
      expect(db.products.get('prod-1')!.stock).toBe(10); // Product untouched!
      expect(payments.initiateRefundForOrder).toHaveBeenCalledTimes(1);
    });

    it('Ekart provider marks collected cancel as MANUAL_REQUIRED without blindly calling DELETE', async () => {
      const ekart = new EkartProvider({ get: () => '' } as any);
      const res = await ekart.cancelShipment({ shiprocketShipmentId: 'EK-123', collected: true });
      expect(res.success).toBe(false);
      expect(res.cancelOutcome).toBe('MANUAL_REQUIRED');
      expect(res.message).toMatch(/Ekart does not support automated cancellation after pickup/i);
    });

    it('delivery after cancellation started closes cancellation as CLOSED_DELIVERED with NO refund/restock', async () => {
      const db = createInMemoryDb(
        makeFakeOrder({
          orderStatus: OrderStatusEnum.SHIPPED,
          cancellationState: 'CANCELLATION_STARTED',
          courierCancelStatus: 'RTO_REQUESTED',
        }),
      );
      const payments: any = { initiateRefundForOrder: jest.fn() };
      const webhook = new EkartWebhookService(db.prisma, { get: () => '' } as any, notifications, undefined, payments);

      await webhook.processPayload({ tracking_id: 'AWB123456', status: 'DELIVERED', ctime: 1798700100000 });

      expect(db.order.orderStatus).toBe(OrderStatusEnum.DELIVERED);
      expect(db.order.cancellationState).toBe('CLOSED_DELIVERED');
      expect(db.order.courierCancelStatus).toBeNull();
      expect(db.variants.get('var-1')!.stock).toBe(5);
      expect(db.products.get('prod-1')!.stock).toBe(10);
      expect(payments.initiateRefundForOrder).not.toHaveBeenCalled();
    });
  });

  describe('Races: double-click, customer + admin together, pickup/OFD during cancel, failed refund', () => {
    it('double-click / concurrent customer + admin cancel only executes courier & refund ONCE', async () => {
      const db = createInMemoryDb(makeFakeOrder({ orderStatus: OrderStatusEnum.PACKED }));
      const shipping: any = {
        getProviderForShipment: () => ({
          providerName: 'DELHIVERY',
          getShipmentTrackingByAwb: jest.fn(async () => ({ activities: [] })),
        }),
        cancelShipmentForOrder: jest.fn(async () => ({
          success: true,
          cancelOutcome: 'CANCELLED',
          message: 'Cancelled',
        })),
      };
      const payments: any = {
        initiateRefundForOrder: jest.fn(async () => ({ refundInitiated: true, amount: 599, message: 'OK' })),
      };
      const deps = { prisma: db.prisma, logger, shippingService: shipping, paymentsService: payments, notificationsService: notifications };

      const [r1, r2] = await Promise.allSettled([
        executeOrderCancellation(deps, { order: db.order, actor: 'CUSTOMER', userId: 'user-1', reasonLabel: 'Changed mind', reasonCode: 'changed_mind' }),
        executeOrderCancellation(deps, { order: db.order, actor: 'ADMIN', adminId: 'adm-1', reasonLabel: 'Admin cancel' }),
      ]);

      const succeeded = [r1, r2].filter((r) => r.status === 'fulfilled');
      const rejected = [r1, r2].filter((r) => r.status === 'rejected');
      expect(succeeded).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(shipping.cancelShipmentForOrder).toHaveBeenCalledTimes(1);
      expect(payments.initiateRefundForOrder).toHaveBeenCalledTimes(1);
      expect(db.variants.get('var-1')!.stock).toBe(7);
      expect(db.products.get('prod-1')!.stock).toBe(10);
    });

    it('pickup scan arriving right before cancel switches PACKED -> CANCELLATION_STARTED (no refund/restock)', async () => {
      const db = createInMemoryDb(makeFakeOrder({ orderStatus: OrderStatusEnum.PACKED }));
      const shipping: any = {
        getProviderForShipment: () => ({
          providerName: 'DELHIVERY',
          getShipmentTrackingByAwb: jest.fn(async () => ({
            activities: [{ date: '2026-12-30T10:00:00Z', 'sr-status-label': 'PICKED UP' }],
          })),
        }),
        cancelShipmentForOrder: jest.fn(async () => ({
          success: true,
          cancelOutcome: 'RTO_REQUESTED',
          message: 'Recall requested',
        })),
      };
      const payments: any = { initiateRefundForOrder: jest.fn() };

      const res = await executeOrderCancellation(
        { prisma: db.prisma, logger, shippingService: shipping, paymentsService: payments, notificationsService: notifications },
        { order: db.order, actor: 'CUSTOMER', userId: 'user-1', reasonLabel: 'Changed mind', reasonCode: 'changed_mind' },
      );

      expect(res.cancellationStarted).toBe(true);
      expect(db.order.orderStatus).toBe(OrderStatusEnum.SHIPPED);
      expect(db.variants.get('var-1')!.stock).toBe(5);
      expect(payments.initiateRefundForOrder).not.toHaveBeenCalled();
    });

    it('OFD scan arriving right before customer cancel blocks with doorstep refusal message', async () => {
      const db = createInMemoryDb(makeFakeOrder({ orderStatus: OrderStatusEnum.SHIPPED }));
      const shipping: any = {
        getProviderForShipment: () => ({
          providerName: 'DELHIVERY',
          getShipmentTrackingByAwb: jest.fn(async () => ({
            activities: [{ date: '2026-12-30T10:00:00Z', 'sr-status-label': 'OUT FOR DELIVERY' }],
          })),
        }),
        cancelShipmentForOrder: jest.fn(),
      };
      await expect(
        executeOrderCancellation(
          { prisma: db.prisma, logger, shippingService: shipping, notificationsService: notifications },
          { order: db.order, actor: 'CUSTOMER', userId: 'user-1', reasonLabel: 'Changed mind', reasonCode: 'changed_mind' },
        ),
      ).rejects.toThrow(buildOutForDeliveryMessage(db.order));
      expect(shipping.cancelShipmentForOrder).not.toHaveBeenCalled();
      expect(db.order.orderStatus).toBe(OrderStatusEnum.OUT_FOR_DELIVERY);
    });

    it('failed refund keeps order CANCELLED & stock restored once while reporting FAILED for admin retry', async () => {
      const db = createInMemoryDb(makeFakeOrder({ orderStatus: OrderStatusEnum.PLACED, trackingNumber: null, shiprocketShipmentId: null, shiprocketOrderId: null }));
      const payments: any = {
        initiateRefundForOrder: jest.fn(async () => ({ refundInitiated: false, amount: 599, message: 'Razorpay 503' })),
      };
      const res = await executeOrderCancellation(
        { prisma: db.prisma, logger, paymentsService: payments, notificationsService: notifications },
        { order: db.order, actor: 'CUSTOMER', userId: 'user-1', reasonLabel: 'Changed mind', reasonCode: 'changed_mind' },
      );
      expect(res.status).toBe(OrderStatusEnum.CANCELLED);
      expect(res.refund.status).toBe('FAILED');
      expect(db.variants.get('var-1')!.stock).toBe(7);
      expect(db.products.get('prod-1')!.stock).toBe(10);
    });

    it('blocks manual admin cancel after DELIVERED and defers refund/restock on OUT_FOR_DELIVERY', async () => {
      const dbDel = createInMemoryDb(makeFakeOrder({ orderStatus: OrderStatusEnum.DELIVERED }));
      const adminDel = new AdminOrdersService(dbDel.prisma, notifications, {} as any, {} as any);
      await expect(adminDel.updateOrderStatus(dbDel.order.id, { status: OrderStatusEnum.CANCELLED } as any)).rejects.toThrow(ConflictException);

      const dbOfd = createInMemoryDb(makeFakeOrder({ orderStatus: OrderStatusEnum.OUT_FOR_DELIVERY }));
      const payments: any = { initiateRefundForOrder: jest.fn() };
      const shipping: any = {
        getProviderForShipment: () => ({ providerName: 'EKART', getShipmentTrackingByAwb: jest.fn(async () => ({ activities: [] })) }),
        cancelShipmentForOrder: jest.fn(async () => ({ success: false, cancelOutcome: 'MANUAL_REQUIRED', message: 'Ekart requires manual intercept' })),
      };
      const adminOfd = new AdminOrdersService(dbOfd.prisma, notifications, {} as any, {} as any, shipping, payments);
      const res = await adminOfd.updateOrderStatus(dbOfd.order.id, { status: OrderStatusEnum.CANCELLED, notes: 'Customer requested' } as any);
      expect((res as any).cancellationStarted).toBe(true);
      expect(dbOfd.variants.get('var-1')!.stock).toBe(5);
      expect(payments.initiateRefundForOrder).not.toHaveBeenCalled();
    });

    it('cancels a newly booked shipment immediately if order was cancelled during createShipment', async () => {
      const db = createInMemoryDb(makeFakeOrder({ orderStatus: OrderStatusEnum.PLACED, trackingNumber: null, shiprocketShipmentId: null, shiprocketOrderId: null }));
      const cancelShipment = jest.fn(async () => ({ success: true, cancelOutcome: 'CANCELLED', message: 'Cancelled raced AWB' }));
      const fakeProvider: any = {
        providerName: 'DELHIVERY',
        isConfigured: () => true,
        createShipment: jest.fn(async () => {
          // Simulate customer cancelling WHILE createShipment was awaiting courier HTTP call:
          db.order.cancellationState = 'PENDING_COURIER_CANCEL';
          return { isConfigured: true, providerName: 'DELHIVERY', orderId: 'ORD-TEST-1', shipmentId: 'RACED-AWB', awbCode: 'RACED-AWB', courierName: 'Delhivery' };
        }),
        cancelShipment,
      };
      const svc = new ShippingService(db.prisma, { get: () => 'DELHIVERY' } as any, { providerName: 'UNCONFIGURED', isConfigured: () => false } as any, notifications, undefined, undefined, fakeProvider);
      const out = await svc.createShipmentForOrder(db.order.id, { pickupLocation: 'WH', packageDetails: { weight: 0.5 } });
      expect(out.success).toBe(false);
      expect(cancelShipment).toHaveBeenCalledWith(expect.objectContaining({ shiprocketShipmentId: 'RACED-AWB', collected: false }));
      expect(db.order.orderStatus).toBe(OrderStatusEnum.PLACED);
    });
  });

  describe('Utilities: backoff, classification & pickup exclusion', () => {
    it('computes exponential backoff and classifies courier errors accurately', () => {
      const now = new Date('2026-12-31T00:00:00Z');
      expect(computeNextCourierCancelRetry(1, now).getTime() - now.getTime()).toBe(60_000);
      expect(computeNextCourierCancelRetry(2, now).getTime() - now.getTime()).toBe(300_000);
      expect(computeNextCourierCancelRetry(5, now).getTime() - now.getTime()).toBe(3_600_000);
      expect(classifyCourierCancelError('Shipment already in transit')).toBe('ALREADY_PICKED_UP');
      expect(classifyCourierCancelError('Parcel is out for delivery')).toBe('OUT_FOR_DELIVERY');
      expect(classifyCourierCancelError('Package delivered')).toBe('DELIVERED');
      expect(classifyCourierCancelError('socket hang up', { isNetworkOrTimeout: true })).toBe('TRANSIENT_ERROR');
      expect(isCancellationBlockingFulfillment({ orderStatus: OrderStatusEnum.PACKED, cancellationState: 'PENDING_COURIER_CANCEL' })).toBe(true);
    });

    it('restores simple product stock ONLY when variantId is null and never double-restores', async () => {
      const db = createInMemoryDb(makeFakeOrder({ items: [{ productId: 'prod-1', variantId: null, quantity: 3 }] }), { productStock: 10, variantStock: 5 });
      const r1 = await restoreOrderStockOnce(db.prisma, db.order.id, db.order.items);
      const r2 = await restoreOrderStockOnce(db.prisma, db.order.id, db.order.items);
      expect(r1.restored).toBe(true);
      expect(r2.restored).toBe(false);
      expect(db.products.get('prod-1')!.stock).toBe(13);
      expect(db.variants.get('var-1')!.stock).toBe(5);
    });
  });
});
