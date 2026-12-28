import { EmailService } from './email.service';
import { buildOrderEmail, OrderEmailDetails } from './order-email.content';
import {
  EcommerceEventType,
  NotificationsService,
} from './notifications.service';
import {
  renderEmailHtml,
  renderEmailText,
} from '../../common/utils/email-layout.util';

const order = {
  id: 'ord_1',
  paymentMethod: 'UPI',
  paymentStatus: 'COMPLETED',
  subtotal: 1200,
  deliveryFee: 50,
  codFee: 0,
  gstAmount: null,
  extraFeeName: null,
  extraFeeAmount: null,
  grandTotal: 1250,
  cancelReason: 'Ordered by mistake',
  trackingNumber: 'AWB123',
  courierPartner: 'Delhivery',
  estimatedDelivery: new Date('2026-12-31T06:00:00Z'),
  address: {
    houseFlat: '12A',
    buildingStreet: 'MG Road',
    landmark: null,
    city: 'Pune',
    state: 'Maharashtra',
    country: 'India',
    pincode: '411001',
  },
  items: [
    {
      productId: 'prod_1',
      productName: 'Dog Collar <script>alert(1)</script>',
      variantName: 'Large',
      quantity: 2,
      price: 600,
      totalPrice: 1200,
    },
  ],
  refundAudits: [{ providerRefundId: 'rfnd_9', transactionReference: null }],
} as OrderEmailDetails;

const build = (
  eventType: EcommerceEventType,
  overrides: Partial<OrderEmailDetails> | null = {},
  params: Record<string, unknown> = {},
  returnWindowDays = 7,
) => {
  const content = buildOrderEmail(
    {
      orderId: 'ord_1',
      orderNumber: 'ORD-001',
      userId: 'user_1',
      customerName: 'Asha',
      eventType,
      ...params,
    },
    overrides && { ...order, ...overrides },
    returnWindowDays,
  );
  return { html: renderEmailHtml(content), text: renderEmailText(content) };
};

describe('order emails', () => {
  it('order placed: lists items, address, payment and totals', () => {
    const { text, html } = build('ORDER_PLACED');
    for (const part of [
      'Large · Qty: 2',
      '₹1,250',
      'MG Road',
      '411001',
      'UPI',
      'Paid',
    ]) {
      expect(text).toContain(part);
    }
    expect(html).toContain('https://kickat.in/orders/ord_1');
  });

  it('COD order: asks for the amount on delivery', () => {
    const { text } = build('ORDER_PLACED', {
      paymentMethod: 'COD',
      paymentStatus: 'PENDING',
    });
    expect(text).toContain('Pay on delivery');
    expect(text).toContain('Please keep ₹1,250 ready');
  });

  it('shipped: shows courier and AWB, and links to the courier', () => {
    const { text } = build('ORDER_STATUS_SHIPPED');
    expect(text).toContain('Tracking number (AWB): AWB123');
    expect(text).toContain(
      'Track Order: https://www.delhivery.com/track/package/AWB123',
    );
    expect(text).toContain('31 Dec');
  });

  it('shipped with an unknown courier: links to our tracking page', () => {
    const { text } = build('ORDER_STATUS_SHIPPED', {
      courierPartner: 'BlueDart',
    });
    expect(text).toContain(
      'Track Order: https://kickat.in/orders/ord_1/tracking',
    );
  });

  it('delivered: links to the review and to a return within the window', () => {
    const { text } = build('ORDER_STATUS_DELIVERED');
    expect(text).toContain('https://kickat.in/product/prod_1#reviews');
    expect(text).toContain('within 7 days');
    expect(text).toContain('https://kickat.in/orders/ord_1/return');
  });

  it('delivered: offers no return when returns are turned off', () => {
    expect(build('ORDER_STATUS_DELIVERED', {}, {}, 0).text).not.toContain(
      '/return',
    );
  });

  it('cancelled: promises a refund only when money was taken', () => {
    const paid = build('ORDER_STATUS_CANCELLED').text;
    expect(paid).toContain('Reason: Ordered by mistake');
    expect(paid).toContain(
      'Your refund goes to your original payment method (UPI)',
    );

    const cod = build('ORDER_STATUS_CANCELLED', {
      paymentMethod: 'COD',
      paymentStatus: 'PENDING',
    }).text;
    expect(cod).toContain('you have not been charged');

    const unpaid = build('ORDER_STATUS_CANCELLED', {
      paymentStatus: 'PENDING',
    }).text;
    expect(unpaid).toContain('nothing to refund');
    expect(unpaid).not.toContain('Your refund goes');
  });

  it('refund: shows amount, method, reference and timeline', () => {
    const { text } = build(
      'ONLINE_REFUND_SUCCESS',
      {},
      { refundAmount: 499.5 },
    );
    for (const part of [
      '₹499.50',
      '(UPI)',
      'Reference: rfnd_9',
      '5–7 business days',
    ]) {
      expect(text).toContain(part);
    }
  });

  it('escapes names from customers and products', () => {
    const { html } = build(
      'ORDER_PLACED',
      {},
      { customerName: '<img src=x onerror=1>' },
    );
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;');
  });

  it('still builds every email when the order cannot be loaded', () => {
    const events: EcommerceEventType[] = [
      'ORDER_PLACED',
      'PAYMENT_SUCCESS',
      'PAYMENT_FAILED',
      'ORDER_STATUS_CONFIRMED',
      'ORDER_STATUS_PACKED',
      'ORDER_STATUS_SHIPPED',
      'ORDER_STATUS_OUT_FOR_DELIVERY',
      'ORDER_STATUS_DELIVERED',
      'ORDER_STATUS_CANCELLED',
      'RETURN_REQUESTED',
      'RETURN_RECEIVED',
      'ONLINE_REFUND_INITIATED',
      'ONLINE_REFUND_SUCCESS',
      'ONLINE_REFUND_FAILED',
      'COD_REFUND_SUCCESS',
    ];
    for (const event of events) {
      const { html, text } = build(event, null);
      expect(html).toContain('ORD-001');
      expect(html + text).not.toMatch(/undefined|null|NaN/);
    }
  });
});

describe('EmailService', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('escapes a plain body before it goes to Resend', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue({ ok: true, json: async () => ({ id: 'm1' }) });
    global.fetch = fetchMock as any;
    const service = new EmailService(
      { notificationLog: { create: jest.fn() } } as any,
      {
        get: (key: string) => (key === 'RESEND_API_KEY' ? 'test' : undefined),
      } as any,
    );
    await service.sendEmail({
      recipient: 'a@example.com',
      subject: 'Hi',
      body: '<b>x</b> & y',
    });
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent.html).toContain('&lt;b&gt;x&lt;/b&gt; &amp; y');
    expect(sent.text).toContain('<b>x</b> & y');
  });
});

describe('newsletter', () => {
  const setup = (alreadyWelcomed: boolean) => {
    const sendEmail = jest.fn().mockResolvedValue({ success: true });
    const prisma = {
      notificationLog: {
        findFirst: jest
          .fn()
          .mockResolvedValue(alreadyWelcomed ? { id: 'log' } : null),
      },
    };
    const service = new NotificationsService(
      prisma as any,
      { sendEmail } as any,
      {} as any,
      {} as any,
      {} as any,
    );
    return { service, sendEmail };
  };

  it('tells support and welcomes the subscriber', async () => {
    const { service, sendEmail } = setup(false);
    await service.notifyNewsletterSubscribe(' New@Example.com ');
    expect(sendEmail.mock.calls.map(([m]) => m.recipient)).toEqual([
      'support@kickat.in',
      'new@example.com',
    ]);
  });

  it('never welcomes the same address twice', async () => {
    const { service, sendEmail } = setup(true);
    await service.notifyNewsletterSubscribe('new@example.com');
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });
});
