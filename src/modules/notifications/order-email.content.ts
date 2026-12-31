import type { Prisma } from '@prisma/client';
import { EmailContent, SITE_URL } from '../../common/utils/email-layout.util';
import { buildCourierTrackingUrl } from '../admin/shipping/tracking-events.util';
import type { EventNotificationParams } from './notifications.service';

export const ORDER_EMAIL_SELECT = {
  id: true,
  paymentMethod: true,
  paymentStatus: true,
  subtotal: true,
  couponCode: true,
  couponDiscountPaise: true,
  coinDiscountPaise: true,
  deliveryFee: true,
  codFee: true,
  gstAmount: true,
  extraFeeName: true,
  extraFeeAmount: true,
  grandTotal: true,
  cancelReason: true,
  trackingNumber: true,
  courierPartner: true,
  estimatedDelivery: true,
  address: {
    select: {
      houseFlat: true,
      buildingStreet: true,
      landmark: true,
      city: true,
      state: true,
      country: true,
      pincode: true,
    },
  },
  items: {
    select: {
      productId: true,
      productName: true,
      variantName: true,
      quantity: true,
      price: true,
      totalPrice: true,
    },
  },
  refundAudits: {
    where: { status: { in: ['REFUND_INITIATED', 'REFUNDED', 'COD_REFUNDED'] } },
    orderBy: { createdAt: 'desc' },
    take: 1,
    select: { providerRefundId: true, transactionReference: true },
  },
} satisfies Prisma.OrderSelect;

export type OrderEmailDetails = Prisma.OrderGetPayload<{
  select: typeof ORDER_EMAIL_SELECT;
}>;

const PAYMENT_METHODS: Record<string, string> = {
  COD: 'Cash on Delivery',
  UPI: 'UPI',
  CARD: 'Card',
  WALLET: 'Wallet',
  NETBANKING: 'Net banking',
};

const PAID_STATUSES = ['COMPLETED', 'REFUND_INITIATED', 'REFUNDED'];

const money = (amount: number) =>
  `₹${Number(amount).toLocaleString('en-IN', {
    minimumFractionDigits: Number.isInteger(Number(amount)) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;

const formatDate = (value?: Date | string | null) => {
  const date = value ? new Date(value) : null;
  if (!date || isNaN(date.getTime())) return undefined;
  return date.toLocaleDateString('en-IN', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  });
};

/** Keeps the rows that have a value */
const rows = (list: Array<[string, string | null | undefined]>) =>
  list.filter((entry): entry is [string, string] => Boolean(entry[1]));

/**
 * The email for one order event. `order` is null when it could not be loaded;
 * the email then leaves those parts out.
 */
export function buildOrderEmail(
  params: EventNotificationParams,
  order: OrderEmailDetails | null,
  returnWindowDays: number,
): EmailContent {
  const orderRef = params.orderNumber || params.orderId;
  const orderUrl = `${SITE_URL}/orders/${encodeURIComponent(order?.id ?? params.orderId)}`;
  const viewOrder = { label: 'View Order Details', url: orderUrl };
  const greeting = params.customerName
    ? `Hi ${params.customerName},`
    : 'Hi there,';

  const methodCode = order?.paymentMethod ?? params.paymentMethod;
  const method = methodCode && (PAYMENT_METHODS[methodCode] ?? methodCode);
  const isCod = methodCode === 'COD';
  const isPaid = PAID_STATUSES.includes(
    String(order?.paymentStatus ?? params.paymentStatus ?? ''),
  );
  const total = order?.grandTotal ?? params.grandTotal;
  const totalText = total != null ? money(total) : undefined;

  const courier = params.courierPartner || order?.courierPartner;
  const awb = params.trackingNumber || order?.trackingNumber;
  const estimated = formatDate(
    params.estimatedDelivery || order?.estimatedDelivery,
  );
  const courierUrl = buildCourierTrackingUrl(courier, awb);

  const address = order?.address && [
    `${order.address.houseFlat}, ${order.address.buildingStreet}`,
    ...(order.address.landmark ? [`Landmark: ${order.address.landmark}`] : []),
    `${order.address.city}, ${order.address.state} - ${order.address.pincode}`,
    order.address.country,
  ];
  const items = order?.items.map((item) => ({
    name: item.productName,
    detail: [
      item.variantName,
      `Qty: ${item.quantity}`,
      `${money(item.price)} each`,
    ]
      .filter(Boolean)
      .join(' · '),
    amount: money(item.totalPrice),
  }));
  const couponDiscount = ((order as any)?.couponDiscountPaise ?? 0) / 100;
  const coinDiscount = ((order as any)?.coinDiscountPaise ?? 0) / 100;
  const totals = order
    ? [
        { label: 'Subtotal', value: money(order.subtotal) },
        ...(couponDiscount > 0
          ? [
              {
                label: (order as any).couponCode
                  ? `Coupon (${(order as any).couponCode})`
                  : 'Coupon discount',
                value: `-${money(couponDiscount)}`,
              },
            ]
          : []),
        ...(coinDiscount > 0
          ? [{ label: 'KickCoins discount', value: `-${money(coinDiscount)}` }]
          : []),
        {
          label: 'Delivery',
          value: order.deliveryFee > 0 ? money(order.deliveryFee) : 'Free',
        },
        ...(order.codFee
          ? [{ label: 'COD fee', value: money(order.codFee) }]
          : []),
        ...(order.gstAmount
          ? [{ label: 'GST', value: money(order.gstAmount) }]
          : []),
        ...(order.extraFeeAmount
          ? [
              {
                label: order.extraFeeName || 'Handling fee',
                value: money(order.extraFeeAmount),
              },
            ]
          : []),
        { label: 'Total', value: money(order.grandTotal), strong: true },
      ]
    : totalText
      ? [{ label: 'Total', value: totalText, strong: true }]
      : [];

  const orderBox = (
    extra: Array<[string, string | null | undefined]> = [],
  ) => ({
    title: 'Order details',
    rows: rows([['Order number', orderRef], ...extra]),
  });
  const paymentRows: Array<[string, string | undefined]> = [
    ['Payment method', method],
    ['Payment status', isPaid ? 'Paid' : isCod ? 'Pay on delivery' : undefined],
  ];
  const deliveryBox = {
    title: 'Delivery details',
    rows: rows([
      ['Order number', orderRef],
      ['Courier partner', courier],
      ['Tracking number (AWB)', awb],
      ['Estimated delivery', estimated],
    ]),
  };
  const payOnDelivery =
    isCod && !isPaid && totalText
      ? [`Please keep ${totalText} ready to pay when your parcel arrives.`]
      : [];

  const refundText =
    params.refundAmount != null ? money(params.refundAmount) : undefined;
  const audit = order?.refundAudits[0];
  const refundBox = (
    status: string,
    destination: string,
    reference?: string | null,
  ) => ({
    title: 'Refund details',
    rows: rows([
      ['Order number', orderRef],
      ['Refund amount', refundText],
      ['Refund to', destination],
      ['Reference', reference],
      ['Status', status],
    ]),
  });
  const originalMethod = `Original payment method${method && !isCod ? ` (${method})` : ''}`;

  switch (params.eventType) {
    case 'ORDER_PLACED':
    case 'ORDER_STATUS_CONFIRMED':
      return {
        preheader: `Order ${orderRef} is confirmed. Here is your summary and what happens next.`,
        badge: { label: 'Confirmed', tone: 'success' },
        heading: 'Thank you for your order!',
        greeting,
        paragraphs: [
          `Thank you for choosing KickAt for your pet. Your order ${orderRef} is confirmed and our team is getting it ready.`,
        ],
        boxes: [orderBox([...paymentRows, ['Estimated delivery', estimated]])],
        items,
        totals,
        address: address ?? undefined,
        steps: {
          title: 'What happens next',
          list: [
            'We check and pack your items. Orders placed before 2:00 PM IST on a business day are usually dispatched the same day.',
            'We email you the courier name and tracking number as soon as your parcel ships.',
            ...payOnDelivery,
            'Need to cancel? You can do it from your order page until the parcel is packed.',
          ],
        },
        cta: viewOrder,
      };

    case 'PAYMENT_SUCCESS':
      return {
        badge: { label: 'Payment received', tone: 'success' },
        heading: 'We have received your payment',
        greeting,
        paragraphs: [
          `Your payment${params.grandTotal != null ? ` of ${money(params.grandTotal)}` : ''} for order ${orderRef} was successful. There is nothing more you need to do.`,
        ],
        boxes: [
          orderBox([
            [
              'Amount paid',
              params.grandTotal != null ? money(params.grandTotal) : totalText,
            ],
            ['Payment method', method],
          ]),
        ],
        items,
        totals,
        cta: viewOrder,
      };

    case 'PAYMENT_FAILED':
      return {
        badge: { label: 'Payment failed', tone: 'danger' },
        heading: 'Your payment did not go through',
        greeting,
        paragraphs: [
          `We could not complete the payment for order ${orderRef}, so the order has not been confirmed yet.`,
          'You can go back to your cart and try again, or choose another payment method.',
        ],
        boxes: [orderBox([['Payment method', method]])],
        items,
        totals,
        note: 'If money left your account, your bank normally returns it within 5–7 business days. Contact us if it does not arrive.',
        cta: { label: 'Return to Cart', url: `${SITE_URL}/cart` },
      };

    case 'ORDER_STATUS_PACKED':
      return {
        badge: { label: 'Packed', tone: 'info' },
        heading: 'Your order is packed',
        greeting,
        paragraphs: [
          `Order ${orderRef} is packed and waiting for our courier partner to collect it. We will email your tracking details once it ships.`,
        ],
        boxes: [deliveryBox],
        items,
        totals,
        address: address ?? undefined,
        cta: viewOrder,
      };

    case 'ORDER_STATUS_SHIPPED':
      return {
        preheader: `Order ${orderRef} has shipped${courier ? ` with ${courier}` : ''}.`,
        badge: { label: 'Shipped', tone: 'info' },
        heading: 'Your order is on its way!',
        greeting,
        paragraphs: [
          `Good news: order ${orderRef} has been handed to ${courier || 'our courier partner'}.`,
          estimated
            ? `We expect it to arrive by ${estimated}. Delivery dates can change with location and weather.`
            : 'You can follow its progress and see the expected delivery date on the tracking page.',
          ...payOnDelivery,
        ],
        boxes: [deliveryBox],
        items,
        totals,
        address: address ?? undefined,
        note: awb
          ? 'Tracking can take up to 24 hours to show the first update.'
          : undefined,
        cta: {
          label: 'Track Order',
          url: courierUrl || `${orderUrl}/tracking`,
        },
        links: [viewOrder],
      };

    case 'ORDER_STATUS_OUT_FOR_DELIVERY':
      return {
        badge: { label: 'Out for delivery', tone: 'info' },
        heading: 'Your order arrives today',
        greeting,
        paragraphs: [
          `Order ${orderRef} is out for delivery. Please keep your phone nearby in case the delivery partner calls.`,
          ...payOnDelivery,
        ],
        boxes: [deliveryBox],
        address: address ?? undefined,
        cta: {
          label: 'Track Order',
          url: courierUrl || `${orderUrl}/tracking`,
        },
        links: [viewOrder],
      };

    case 'ORDER_STATUS_DELIVERED':
      return {
        preheader: 'Tell us how your pet likes it.',
        badge: { label: 'Delivered', tone: 'success' },
        heading: 'Your order has been delivered',
        greeting,
        paragraphs: [
          `Order ${orderRef} has been delivered. Thank you for shopping with KickAt! We hope your pet loves it.`,
          'Your review helps other pet parents choose. It only takes a minute.',
        ],
        boxes: [orderBox()],
        items: items?.map((item, i) => ({
          ...item,
          link: {
            label: 'Write a review',
            url: `${SITE_URL}/product/${encodeURIComponent(order!.items[i].productId)}#reviews`,
          },
        })),
        totals,
        note:
          returnWindowDays > 0
            ? `Something not right? You can request a return for eligible items within ${returnWindowDays} day${returnWindowDays === 1 ? '' : 's'} of delivery.`
            : 'Something not right? Contact us and we will help.',
        cta: viewOrder,
        links:
          returnWindowDays > 0
            ? [{ label: 'Request a return', url: `${orderUrl}/return` }]
            : undefined,
      };

    case 'ORDER_STATUS_CANCELLED':
      return {
        badge: { label: 'Cancelled', tone: 'danger' },
        heading: 'Your order has been cancelled',
        greeting,
        paragraphs: [
          `Order ${orderRef} is now cancelled and closed. The items have been released and nothing will be shipped.`,
          !order
            ? 'If you had already paid, your refund goes to your original payment method, normally within 5–7 business days.'
            : isPaid
              ? `Your refund goes to your original payment method${method && !isCod ? ` (${method})` : ''}. It normally reaches your account within 5–7 business days. We will email you once it has started.`
              : isCod
                ? 'This was a Cash on Delivery order, so you have not been charged.'
                : 'We did not receive a payment for this order, so there is nothing to refund. If money left your account, your bank normally returns it within 5–7 business days.',
        ],
        boxes: [
          orderBox([
            ['Reason', params.reason || order?.cancelReason],
            ['Payment method', method],
          ]),
        ],
        items,
        totals,
        cta: viewOrder,
        links: [{ label: 'Continue shopping', url: SITE_URL }],
      };

    case 'RETURN_REQUESTED':
      return {
        badge: { label: 'Return requested', tone: 'warning' },
        heading: 'We have received your return request',
        greeting,
        paragraphs: [
          `Your return request for order ${orderRef} has been submitted.`,
        ],
        boxes: [orderBox()],
        steps: {
          title: 'What happens next',
          list: [
            'We arrange a pickup. Please keep the items unused and in their original packaging.',
            'We check the items once they reach our warehouse.',
            'If they pass the check, we start your refund and email you.',
          ],
        },
        cta: viewOrder,
      };

    case 'RETURN_RECEIVED':
      return {
        badge: { label: 'Return received', tone: 'info' },
        heading: 'Your return has reached us',
        greeting,
        paragraphs: [
          `We have received your returned item(s) for order ${orderRef}. Our team will check them, and we will email you about your refund.`,
        ],
        boxes: [orderBox()],
        cta: viewOrder,
      };

    case 'ONLINE_REFUND_INITIATED':
      return {
        badge: { label: 'Refund started', tone: 'warning' },
        heading: 'Your refund is on its way',
        greeting,
        paragraphs: [
          `We have started your refund${refundText ? ` of ${refundText}` : ''} for order ${orderRef} through Razorpay.`,
          'It normally reaches your account within 5–7 business days, depending on your bank.',
        ],
        boxes: [
          refundBox(
            'Started',
            originalMethod,
            params.transactionReference || audit?.providerRefundId,
          ),
        ],
        cta: viewOrder,
      };

    case 'ONLINE_REFUND_SUCCESS':
      return {
        badge: { label: 'Refunded', tone: 'success' },
        heading: 'Your refund has been processed',
        greeting,
        paragraphs: [
          `Razorpay has processed your refund${refundText ? ` of ${refundText}` : ''} for order ${orderRef}.`,
          'Your bank may take up to 5–7 business days to show it. If it does not appear by then, give your bank the reference number below.',
        ],
        boxes: [
          refundBox(
            'Processed',
            originalMethod,
            params.transactionReference || audit?.providerRefundId,
          ),
        ],
        cta: viewOrder,
      };

    case 'ONLINE_REFUND_FAILED':
      return {
        badge: { label: 'Refund delayed', tone: 'warning' },
        heading: 'Your refund needs a little more time',
        greeting,
        paragraphs: [
          `There was a problem sending your refund${refundText ? ` of ${refundText}` : ''} for order ${orderRef}. Our team has been told and will look into it.`,
          'You do not need to do anything. If you have questions, contact us with your order number.',
        ],
        boxes: [refundBox('Being reviewed', originalMethod)],
        cta: viewOrder,
      };

    case 'COD_REFUND_SUCCESS':
      return {
        badge: { label: 'Refunded', tone: 'success' },
        heading: 'Your refund has been sent',
        greeting,
        paragraphs: [
          `We have sent your refund${refundText ? ` of ${refundText}` : ''} for Cash on Delivery order ${orderRef}.`,
          'Your bank may take up to 5–7 business days to show it.',
        ],
        boxes: [
          refundBox(
            'Completed',
            'The UPI ID or bank account you gave us',
            params.transactionReference || audit?.transactionReference,
          ),
        ],
        cta: viewOrder,
      };

    default:
      return {
        heading: 'An update on your order',
        greeting,
        paragraphs: [`There is an update on order ${orderRef}.`],
        boxes: [orderBox()],
        cta: viewOrder,
      };
  }
}

export function buildNewsletterWelcomeEmail(): EmailContent {
  return {
    preheader: 'Thanks for subscribing to KickAt.',
    badge: { label: 'Subscribed', tone: 'success' },
    heading: 'Welcome to the KickAt family!',
    greeting: 'Hi there,',
    paragraphs: [
      'Thank you for subscribing to the KickAt newsletter. We will write to you about new products, offers and pet care tips.',
    ],
    cta: { label: 'Start Shopping', url: SITE_URL },
    note: 'Did not subscribe, or want to stop? Email us at support@kickat.in and we will remove you. KickAt will never ask for your password, OTP or card details by email.',
  };
}
