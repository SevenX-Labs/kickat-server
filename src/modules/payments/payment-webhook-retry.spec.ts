import { ServiceUnavailableException } from '@nestjs/common';
import { PaymentsService } from './payments.service';

/** A tiny in-memory webhook_logs table with the same rules as the real one. */
function webhookTable() {
  const rows = new Map<string, any>();
  return {
    rows,
    createMany: jest.fn(async ({ data: [row] }: any) => {
      if (rows.has(row.eventId)) return { count: 0 };
      rows.set(row.eventId, { ...row });
      return { count: 1 };
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const row = rows.get(where.eventId);
      const stuckBefore = where.OR[1].processedAt.lt;
      const free =
        row.status === 'FAILED' ||
        (row.status === 'PROCESSING' && row.processedAt < stuckBefore);
      if (free) Object.assign(row, data);
      return { count: free ? 1 : 0 };
    }),
    findUnique: jest.fn(async ({ where }: any) => rows.get(where.eventId)),
    update: jest.fn(async ({ where, data }: any) =>
      Object.assign(rows.get(where.eventId), data),
    ),
  };
}

function setup(state: { payment?: string; order?: string; paid?: string } = {}) {
  const order: any = {
    id: 'o1', orderNumber: 'ORD-1', userId: 'u1', grandTotal: 500, items: [],
    orderStatus: state.order ?? 'PENDING',
    paymentStatus: state.paid ?? 'PENDING',
    updatedAt: new Date(),
  };
  const payment: any = {
    id: 'p1', orderId: 'o1', userId: 'u1', amount: 500,
    status: state.payment ?? 'PENDING', order,
  };
  let placed = 0;
  const prisma: any = {
    webhookLog: webhookTable(),
    payment: {
      findFirst: jest.fn(async () => ({ ...payment })),
      update: jest.fn(async ({ data }: any) => Object.assign(payment, data)),
    },
    order: {
      findUnique: jest.fn(async () => ({ ...order })),
      findFirst: jest.fn(async () => null),
      updateMany: jest.fn(async ({ where, data }: any) => {
        if (where.orderStatus !== order.orderStatus || order.paymentStatus === 'COMPLETED') {
          return { count: 0 };
        }
        Object.assign(order, data);
        if (data.orderStatus === 'PLACED') placed++;
        return { count: 1 };
      }),
    },
    cartItem: { deleteMany: jest.fn() },
    stockReservation: { updateMany: jest.fn() },
    $transaction: jest.fn(async (run: any) => run(prisma)),
  };
  // Redis being down must never make an event look "already processed".
  const redis: any = { setNX: jest.fn().mockResolvedValue(false), del: jest.fn().mockResolvedValue(undefined) };
  const notifications: any = { notifyOrderPlaced: jest.fn(), notifyPaymentSuccess: jest.fn() };
  const shipping: any = { createShipmentForOrder: jest.fn().mockResolvedValue({}) };
  const service = new PaymentsService(
    prisma, redis, { verifyWebhookSignature: () => true } as any, notifications, shipping,
  );
  const send = () =>
    service.handleWebhook('sig', {
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_1', order_id: 'order_1' } } },
    }, undefined, 'evt_1');
  return { prisma, order, payment, shipping, notifications, send, service, placed: () => placed, log: () => prisma.webhookLog.rows.get('evt_1') };
}

describe('Razorpay webhook: crash, retry and duplicates', () => {
  it('handles an event while Redis is down', async () => {
    const t = setup();
    await t.send();
    expect(t.order).toMatchObject({ orderStatus: 'PLACED', paymentStatus: 'COMPLETED' });
    expect(t.log().status).toBe('SUCCESS');
  });

  it('is not done until handled: a failure answers with an error and the retry finishes it', async () => {
    const t = setup();
    t.prisma.$transaction.mockRejectedValueOnce(new Error('database lost'));
    await expect(t.send()).rejects.toThrow('database lost');
    // The payment was saved, the order was not placed.
    expect(t.payment.status).toBe('COMPLETED');
    expect(t.order.orderStatus).toBe('PENDING');
    expect(t.log()).toMatchObject({ status: 'FAILED', error: 'database lost' });

    await t.send();
    expect(t.order.orderStatus).toBe('PLACED');
    expect(t.log()).toMatchObject({ status: 'SUCCESS', error: null });
    expect(t.placed()).toBe(1);
  });

  it('takes over an event whose server died, but not one still in progress', async () => {
    const t = setup();
    t.prisma.webhookLog.rows.set('evt_1', {
      eventId: 'evt_1', status: 'PROCESSING', processedAt: new Date(),
    });
    await expect(t.send()).rejects.toThrow(ServiceUnavailableException);
    expect(t.placed()).toBe(0);

    t.log().processedAt = new Date(Date.now() - 3 * 60 * 1000);
    await t.send();
    expect(t.placed()).toBe(1);
  });

  it('places the order and books the courier once for repeated and simultaneous deliveries', async () => {
    const t = setup();
    const results = await Promise.allSettled([t.send(), t.send(), t.send()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await t.send()).message).toBe('Webhook event already processed');
    expect(t.placed()).toBe(1);
    expect(t.shipping.createShipmentForOrder).toHaveBeenCalledTimes(1);
  });

  it('books the courier on retry when the server died right after placing the order', async () => {
    const t = setup({ payment: 'COMPLETED', order: 'PLACED', paid: 'COMPLETED' });
    t.prisma.webhookLog.rows.set('evt_1', { eventId: 'evt_1', status: 'FAILED' });
    await t.send();
    expect(t.shipping.createShipmentForOrder).toHaveBeenCalledTimes(1);
    expect(t.placed()).toBe(0);
  });

  it('refunds on retry when the server died before the refund of a cancelled order', async () => {
    const t = setup({ payment: 'COMPLETED', order: 'CANCELLED', paid: 'COMPLETED' });
    const refund = jest.spyOn(t.service, 'initiateRefundForOrder').mockResolvedValue({
      success: true, refundInitiated: true, message: 'ok',
    });
    t.prisma.webhookLog.rows.set('evt_1', { eventId: 'evt_1', status: 'FAILED' });
    t.prisma.order.findFirst.mockResolvedValue({ id: 'o1' });
    await t.send();
    expect(refund).toHaveBeenCalledTimes(1);
  });

  it.each(['REFUND_INITIATED', 'REFUNDED'])('a late event does not undo a %s payment', async (status) => {
    const t = setup({ payment: status, order: 'CANCELLED', paid: status });
    await t.send();
    expect(t.payment.status).toBe(status);
    expect(t.placed()).toBe(0);
  });
});
