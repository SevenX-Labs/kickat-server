import { UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { OrderStatusEnum } from '@prisma/client';
import * as http from 'http';
import { AddressInfo } from 'net';
import request from 'supertest';
import { mapDelhiveryStatus } from './delhivery-status.util';
import { DelhiveryWebhookService } from './delhivery-webhook.service';
import { DelhiveryProvider } from './providers/delhivery.provider';
import { ShipmentTrackingSyncService } from './shipment-tracking-sync.service';
import { ShippingController } from './shipping.controller';
import { ShippingModule } from './shipping.module';
import { ShippingService } from './shipping.service';
import { parseProviderScan } from './tracking-events.util';

const config = (values: Record<string, string>): any => ({
  get: (key: string, fallback?: string) => values[key] ?? fallback,
});

describe('mapDelhiveryStatus', () => {
  it.each([
    ['Dispatched', 'UD', 'OUT FOR DELIVERY'],
    ['Dispatched', 'PP', 'OUT FOR PICKUP'],
    ['Dispatched', 'RT', 'RTO OUT FOR DELIVERY'],
    ['In\u00ad Transit', 'UD', 'IN TRANSIT'],
    ['In Transit', 'RT', 'RTO IN TRANSIT'],
    ['Pending', 'UD', 'REACHED AT DESTINATION'],
    ['Delivered', 'DL', 'DELIVERED'],
    ['RTO', 'DL', 'RTO DELIVERED'],
    ['DTO', 'DL', 'DELIVERED'],
    ['Canceled', 'CN', 'CANCELLED'],
    ['Cancelled', 'UD', 'CANCELLED'],
    ['Canceled', 'UD', 'CANCELLED'],
  ])('%s/%s -> %s', (status, type, expected) => {
    expect(mapDelhiveryStatus(status, type)).toBe(expected);
  });
});

it('tells a cancelled shipment from a missed pickup', () => {
  expect(
    mapDelhiveryStatus('Not Picked', 'UD', 'Order cancelled by merchant/shipper'),
  ).toBe('CANCELLED');
  expect(
    mapDelhiveryStatus('Not Picked', 'UD', 'Shipment not received from client'),
  ).toBe('NOT PICKED');
  expect(mapDelhiveryStatus('Manifested', 'UD', null, 'DTUP-210')).toBe(
    'CANCELLED',
  );
  // A code left over on a moving parcel never cancels it.
  expect(mapDelhiveryStatus('In Transit', 'UD', null, 'DTUP-210')).toBe(
    'IN TRANSIT',
  );
});

describe('DelhiveryProvider over HTTP', () => {
  let server: http.Server;
  let provider: DelhiveryProvider;
  let requests: Array<{ url: string; auth?: string; body: string }>;
  let routes: Record<string, any>;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const url = req.url || '';
        requests.push({ url, auth: req.headers.authorization, body });
        const key = Object.keys(routes).find((prefix) => url.startsWith(prefix));
        res.statusCode = key ? 200 : 404;
        res.end(JSON.stringify(key ? routes[key] : { error: 'not found' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    provider = new DelhiveryProvider(
      config({
        DELHIVERY_API_KEY: 'key',
        DELHIVERY_BASE_URL: `http://127.0.0.1:${port}/`,
        DELHIVERY_PICKUP_LOCATION: 'WH One',
        DELHIVERY_PICKUP_PINCODE: '721643',
      }),
    );
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));
  beforeEach(() => {
    requests = [];
    routes = {};
  });

  const pin = (extra = {}) => ({
    delivery_codes: [
      { postal_code: { pin: 400001, pre_paid: 'Y', cod: 'Y', ...extra } },
    ],
  });
  const query = {
    pickupPostcode: '721643',
    deliveryPostcode: '400001',
    weight: 1,
    cod: true,
  };

  it('reads serviceability, COD and ETA', async () => {
    routes['/c/api/pin-codes'] = pin({ cod: 'N' });
    routes['/api/dc/expected_tat'] = { success: true, data: { tat: 4 } };
    expect(await provider.checkServiceability(query)).toMatchObject({
      isServiceable: true,
      codAvailable: false,
      estimatedDeliveryDays: 4,
    });
    expect(requests[0].auth).toBe('Token key');
  });

  it('stays serviceable without an ETA', async () => {
    routes['/c/api/pin-codes'] = pin();
    const res = await provider.checkServiceability(query);
    expect(res.isServiceable).toBe(true);
    expect(res.estimatedDeliveryDays).toBeUndefined();
  });

  it('is unserviceable for unknown and embargoed pincodes', async () => {
    routes['/c/api/pin-codes'] = { delivery_codes: [] };
    expect((await provider.checkServiceability(query)).isServiceable).toBe(false);
    routes['/c/api/pin-codes'] = pin({ remarks: 'Embargo' });
    expect((await provider.checkServiceability(query)).isServiceable).toBe(false);
  });

  it('throws rather than reporting unserviceable on API failure', async () => {
    await expect(provider.checkServiceability(query)).rejects.toThrow('404');
  });

  const shipment: any = {
    orderId: '1',
    orderNumber: 'ORD-1',
    paymentMethod: 'COD',
    subtotal: 500,
    grandTotal: 549,
    packageDetails: { weight: 1.25, length: 20, breadth: 15, height: 10 },
    customer: { name: 'Asha & Co', phone: '+91 98765 43210' },
    shippingAddress: {
      houseFlat: 'Flat #4',
      buildingStreet: 'MG Road; East',
      city: 'Mumbai',
      state: 'Maharashtra',
      pincode: '400001',
    },
    items: [{ productName: 'Cat 100% Food', quantity: 2, price: 250 }],
  };

  it('manifests a COD shipment in grams without rejected characters', async () => {
    routes['/api/cmu/create.json'] = {
      success: true,
      packages: [{ status: 'Success', waybill: '123' }],
    };
    expect((await provider.createShipment(shipment)).awbCode).toBe('123');

    const form = new URLSearchParams(requests[0].body);
    expect(form.get('format')).toBe('json');
    const data = JSON.parse(form.get('data') as string);
    expect(data.pickup_location).toEqual({ name: 'WH One' });
    expect(data.shipments[0]).toMatchObject({
      order: 'ORD-1',
      payment_mode: 'COD',
      cod_amount: 549,
      weight: 1250,
      phone: '9876543210',
      pin: '400001',
    });
    expect(form.get('data')).not.toMatch(/[&#%;\\]/);
  });

  it('surfaces the rejection reason', async () => {
    routes['/api/cmu/create.json'] = {
      success: false,
      packages: [{ status: 'Fail', waybill: '', remarks: ['Bad pickup'] }],
    };
    await expect(provider.createShipment(shipment)).rejects.toThrow('Bad pickup');
  });

  it('adopts the existing waybill when a retry is a duplicate', async () => {
    routes['/api/cmu/create.json'] = {
      success: false,
      packages: [{ status: 'Fail', remarks: ['Duplicate order id'] }],
    };
    routes['/api/v1/packages/json/?ref_ids=ORD-1'] = {
      ShipmentData: [
        { Shipment: { AWB: '77', ReferenceNo: 'ORD-1', Status: { StatusType: 'UD' } } },
      ],
    };
    expect((await provider.createShipment(shipment)).awbCode).toBe('77');
  });

  it('returns newest-first scans with IST times, de-duplicated', async () => {
    routes['/api/v1/packages/json'] = {
      ShipmentData: [
        {
          Shipment: {
            ReferenceNo: 'ORD-1',
            Status: {
              Status: 'Dispatched',
              StatusType: 'UD',
              StatusDateTime: '2026-01-02T10:00:00.500',
            },
            Scans: [
              { ScanDetail: { Scan: 'Manifested', ScanType: 'UD', StatusDateTime: '2026-01-01T10:00:00.123' } },
              { ScanDetail: { Scan: 'Dispatched', ScanType: 'UD', StatusDateTime: '2026-01-02T10:00:00', ScannedLocation: 'Mumbai' } },
            ],
          },
        },
      ],
    };
    const res = await provider.getShipmentTrackingByAwb('123');
    expect(res.activities).toHaveLength(2);
    expect(parseProviderScan(res.activities[0])).toMatchObject({
      stage: 'OUT_FOR_DELIVERY',
      location: 'Mumbai',
      eventAt: new Date('2026-01-02T04:30:00Z'),
    });
  });

  it('finds a cancellation hidden behind a later not-received scan', async () => {
    const scan = (StatusDateTime: string, Instructions: string) => ({
      ScanDetail: { Scan: 'Not Picked', ScanType: 'UD', StatusDateTime, Instructions },
    });
    const shipment: any = {
      ReferenceNo: 'ORD-1',
      Status: {
        Status: 'Not Picked',
        StatusType: 'UD',
        StatusDateTime: '2026-12-25T19:01:24.936',
        Instructions: 'Shipment not received from client',
      },
      Scans: [scan('2026-12-25T19:01:20', 'Order cancelled by merchant/shipper')],
    };
    routes['/api/v1/packages/json'] = { ShipmentData: [{ Shipment: shipment }] };
    const res = await provider.getShipmentTrackingByAwb('1');
    expect(res.currentStatus).toBe('CANCELLED');
    expect(res.latestStatusPayload.Shipment.Status.Instructions).toMatch(/cancelled/);

    shipment.Scans = [scan('2026-12-25T19:01:20', 'Pickup rescheduled')];
    expect((await provider.getShipmentTrackingByAwb('1')).currentStatus).toBe(
      'NOT PICKED',
    );
  });

  describe('cancelled in Delhivery One (X-PNP)', () => {
    // What Delhivery reports for AWB 24029810000066.
    const cancelledShipment = (scans: any[] = []) => ({
      ReferenceNo: 'ORD-1',
      Status: {
        Status: 'Not Picked',
        StatusType: 'UD',
        StatusCode: 'X-PNP',
        StatusDateTime: '2026-12-25T19:01:24.936',
        Instructions: 'Shipment not received from client',
      },
      Scans: [
        { ScanDetail: { Scan: 'Manifested', ScanType: 'UD', StatusCode: 'X-UCI', StatusDateTime: '2026-12-25T18:43:45', Instructions: 'Manifest uploaded' } },
        ...scans,
      ],
    });
    const track = (Shipment: any) => {
      routes['/api/v1/packages/json'] = { ShipmentData: [{ Shipment }] };
      return provider.getShipmentTrackingByAwb('1');
    };

    it('is a cancellation, and the webhook pipeline reads it as one', async () => {
      const res = await track(cancelledShipment());
      expect(res.currentStatus).toBe('CANCELLED');
      const webhook = new DelhiveryWebhookService({} as any, config({}), {} as any);
      expect(webhook.extractPayloadFields(res.latestStatusPayload).rawStatus).toBe(
        'CANCELLED',
      );
    });

    it('is not one when Delhivery gave up after failed pickups', async () => {
      const res = await track(
        cancelledShipment([
          { ScanDetail: { Scan: 'Manifested', ScanType: 'UD', StatusCode: 'FMEOD-152', StatusDateTime: '2026-12-25T18:50:00' } },
        ]),
      );
      expect(res.currentStatus).toBe('NOT PICKED');
    });

    it('never cancels a parcel that is already moving', async () => {
      const shipment = cancelledShipment();
      shipment.Scans.push({ ScanDetail: shipment.Status } as any, {
        ScanDetail: { Scan: 'Not Picked', ScanType: 'UD', StatusCode: 'X-PNP', StatusDateTime: '2026-12-25T19:01:24' },
      } as any);
      shipment.Status = {
        Status: 'In Transit', StatusType: 'UD', StatusCode: 'X-PPOM',
        StatusDateTime: '2026-12-26T10:00:00', Instructions: 'Picked up',
      };
      const res = await track(shipment);
      expect(res.currentStatus).toBe('IN TRANSIT');
      expect(res.latestStatusPayload.Shipment.Status.Status).toBe('In Transit');
    });
  });

  it('treats a waybill without data as not scanned yet', async () => {
    routes['/api/v1/packages/json'] = { Error: 'Data does not exists' };
    expect((await provider.getShipmentTrackingByAwb('1')).activities).toEqual([]);
  });

  it('reports a refused cancellation as a failure', async () => {
    routes['/api/p/edit'] = { status: false, remark: 'Already delivered' };
    expect(
      await provider.cancelShipment({ shiprocketShipmentId: '1' }),
    ).toMatchObject({ success: false });
  });
});

describe('DelhiveryWebhookService', () => {
  const payload = (Status: string, StatusType: string) => ({
    Shipment: {
      AWB: '123',
      ReferenceNo: 'ORD-1',
      Status: {
        Status,
        StatusType,
        StatusDateTime: '2026-01-02T10:00:00.500',
        StatusLocation: 'Mumbai',
        Instructions: 'note',
      },
    },
  });

  function setup(orderStatus: OrderStatusEnum, orderReturn: any = null) {
    const order: any = {
      id: 'o1',
      orderNumber: 'ORD-1',
      userId: 'u1',
      orderStatus,
      paymentMethod: 'COD',
      paymentStatus: 'PENDING',
      trackingNumber: '123',
      courierPartner: 'Delhivery',
      shippingProvider: 'DELHIVERY',
      items: [],
    };
    const prisma: any = {
      order: {
        findFirst: jest.fn().mockResolvedValue(order),
        findUnique: jest.fn().mockResolvedValue(order),
        update: jest.fn(({ data }) => Promise.resolve({ ...order, ...data })),
        updateMany: jest.fn(({ data }) => {
          prisma.order.update({ data });
          return Promise.resolve({ count: 1 });
        }),
      },
      orderReturn: {
        findFirst: jest.fn().mockResolvedValue(orderReturn && { ...orderReturn, order }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      payment: { updateMany: jest.fn() },
      webhookLog: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn() },
    };
    prisma.$transaction = jest.fn((run) => run(prisma));
    const notifications: any = {
      notifyOrderStatusChange: jest.fn(),
      notifyReturnStatus: jest.fn(),
    };
    const events: any = { recordEvents: jest.fn() };
    const service = new DelhiveryWebhookService(
      prisma,
      config({ DELHIVERY_WEBHOOK_SECRET: 'sekret' }),
      notifications,
      events,
    );
    const send = (body: any, authorization = 'Bearer sekret') =>
      service.processWebhook({ headers: { authorization }, body });
    return { prisma, events, notifications, send, service };
  }

  it.each(['', 'Bearer wrong'])('rejects credentials "%s"', async (header) => {
    const { send, prisma } = setup(OrderStatusEnum.PACKED);
    await expect(send(payload('Delivered', 'DL'), header)).rejects.toThrow(
      UnauthorizedException,
    );
    expect(prisma.order.update).not.toHaveBeenCalled();
  });

  it('moves a dispatched parcel to out for delivery', async () => {
    const { send, prisma, events } = setup(OrderStatusEnum.SHIPPED);
    await send(payload('Dispatched', 'UD'));
    expect(prisma.order.update.mock.calls[0][0].data.orderStatus).toBe(
      OrderStatusEnum.OUT_FOR_DELIVERY,
    );
    expect(events.recordEvents.mock.calls[0][1][0]).toMatchObject({
      stage: 'OUT_FOR_DELIVERY',
      eventAt: new Date('2026-01-02T04:30:00Z'),
    });
  });

  it('treats DL/RTO as returned to origin, never delivered', async () => {
    const { send, prisma } = setup(OrderStatusEnum.RTO_IN_TRANSIT);
    await send(payload('RTO', 'DL'));
    const data = prisma.order.update.mock.calls[0][0].data;
    expect(data.orderStatus).toBe(OrderStatusEnum.RTO_DELIVERED);
    expect(data.paymentStatus).toBeUndefined();
  });

  describe('shipment cancelled in Delhivery', () => {
    const cancelled = payload('Not Picked', 'UD');
    cancelled.Shipment.Status.Instructions = 'Order cancelled by merchant/shipper';

    async function run(claimCount: number, body: any = cancelled) {
      const ctx = setup(OrderStatusEnum.SHIPPED);
      Object.assign(await ctx.prisma.order.findUnique(), {
        paymentMethod: 'UPI',
        paymentStatus: 'COMPLETED',
      });
      ctx.events.recordEvents.mockResolvedValue(1);
      ctx.prisma.order.updateMany = jest.fn().mockResolvedValue({ count: claimCount });
      ctx.prisma.orderItem = {
        findMany: jest.fn().mockResolvedValue([{ productId: 'p1', variantId: null, quantity: 2 }]),
      };
      ctx.prisma.product = { update: jest.fn() };
      const payments: any = {
        initiateRefundForOrder: jest.fn().mockResolvedValue({ refundInitiated: true }),
      };
      const service = new DelhiveryWebhookService(
        ctx.prisma, config({}), ctx.notifications, ctx.events, payments,
      );
      await service.processPayload(body);
      return { ...ctx, payments };
    }

    it('cancels, restocks, notifies and refunds', async () => {
      const { prisma, notifications, payments } = await run(1);
      expect(prisma.order.updateMany.mock.calls[0][0].data.orderStatus).toBe('CANCELLED');
      expect(prisma.product.update).toHaveBeenCalledWith({
        where: { id: 'p1' },
        data: { stock: { increment: 2 } },
      });
      expect(notifications.notifyOrderStatusChange).toHaveBeenCalledTimes(1);
      expect(payments.initiateRefundForOrder).toHaveBeenCalledTimes(1);
    });

    it('does nothing twice when the order was already cancelled', async () => {
      const { prisma, notifications, payments } = await run(0);
      expect(prisma.product.update).not.toHaveBeenCalled();
      expect(notifications.notifyOrderStatusChange).not.toHaveBeenCalled();
      expect(payments.initiateRefundForOrder).not.toHaveBeenCalled();
    });

    it('ignores an old waybill of a rebooked order', async () => {
      const { prisma } = await run(1, {
        Shipment: { ...cancelled.Shipment, AWB: 'OLD' },
      });
      expect(prisma.order.updateMany).not.toHaveBeenCalled();
    });
  });

  it('refunds a prepaid RTO while the payment is still COMPLETED', async () => {
    const { prisma, notifications } = setup(OrderStatusEnum.RTO_IN_TRANSIT);
    const order = await prisma.order.findUnique();
    Object.assign(order, { paymentMethod: 'UPI', paymentStatus: 'COMPLETED', grandTotal: 125 });
    const payments: any = {
      initiateRefundForOrder: jest.fn().mockResolvedValue({ refundInitiated: true }),
    };
    const service = new DelhiveryWebhookService(
      prisma, config({}), notifications, undefined, payments,
    );
    await service.processPayload(payload('RTO', 'DL'));
    expect(payments.initiateRefundForOrder).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: 'o1', amount: 125 }),
    );
    for (const [{ data }] of prisma.order.update.mock.calls) {
      expect(data.paymentStatus).toBeUndefined();
    }
  });

  it('applies return scans to the return, not the order', async () => {
    const { send, prisma, notifications } = setup(
      OrderStatusEnum.RETURN_INITIATED,
      { id: 'r1', orderId: 'o1', userId: 'u1', status: 'IN_TRANSIT' },
    );
    await send(payload('DTO', 'DL'));
    expect(prisma.orderReturn.updateMany).toHaveBeenCalledWith({
      where: { id: 'r1', status: 'IN_TRANSIT' },
      data: { status: 'RETURN_RECEIVED' },
    });
    expect(prisma.order.update).not.toHaveBeenCalled();
    expect(notifications.notifyReturnStatus).toHaveBeenCalled();
  });

  it('cancels the order when admin Track finds the shipment cancelled', async () => {
    const { service, prisma, events, notifications } = setup(OrderStatusEnum.SHIPPED);
    events.recordEvents.mockResolvedValue(1);
    prisma.order.updateMany = jest.fn().mockResolvedValue({ count: 1 });
    prisma.orderItem = {
      findMany: jest.fn().mockResolvedValue([{ productId: 'p1', variantId: null, quantity: 1 }]),
    };
    prisma.product = { update: jest.fn() };
    const provider = {
      getShipmentTrackingByAwb: jest.fn().mockResolvedValue({
        awb: '123',
        activities: [{ date: '2026-12-25T13:31:24.000Z', 'sr-status-label': 'CANCELLED' }],
        latestStatusPayload: payload('Cancelled', 'UD'),
      }),
    };
    const sync = new ShipmentTrackingSyncService(
      prisma, { getProviderForShipment: () => provider } as any,
      events, service, notifications, service,
    );
    const shipping: any = { getShipmentTracking: jest.fn() };
    await new ShippingController(shipping, sync as any).getShipmentTracking('o1');
    expect(prisma.order.updateMany.mock.calls[0][0].data.orderStatus).toBe('CANCELLED');
    expect(prisma.product.update).toHaveBeenCalledTimes(1);
    expect(notifications.notifyOrderStatusChange).toHaveBeenCalledTimes(1);
  });

  it('makes admin Track wait for a slow sync, but not the customer page', async () => {
    jest.useFakeTimers();
    try {
      const { service, prisma, events, notifications } = setup(OrderStatusEnum.SHIPPED);
      const sync = new ShipmentTrackingSyncService(
        prisma, {} as any, events, service, notifications, service,
      );
      jest.spyOn(sync, 'syncOrderTracking').mockImplementation(
        () => new Promise((resolve) => setTimeout(resolve, 6000)) as any,
      );
      let customer = false;
      let admin = false;
      void sync.refreshIfStale('o1').then(() => (customer = true));
      void sync.refreshIfStale('o1', { force: true }).then(() => (admin = true));
      await jest.advanceTimersByTimeAsync(5000);
      expect([customer, admin]).toEqual([true, false]);
      await jest.advanceTimersByTimeAsync(1500);
      expect(admin).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('lets polling drive RTO through the same pipeline', async () => {
    const { service, prisma, events, notifications } = setup(
      OrderStatusEnum.OUT_FOR_DELIVERY,
    );
    const latest = payload('In Transit', 'RT');
    prisma.order.updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const provider = {
      getShipmentTrackingByAwb: jest.fn().mockResolvedValue({
        awb: '123',
        activities: [
          { date: '2026-01-02T04:30:00.000Z', 'sr-status-label': 'RTO IN TRANSIT' },
        ],
        latestStatusPayload: latest,
      }),
    };
    const sync = new ShipmentTrackingSyncService(
      prisma,
      { getProviderForShipment: () => provider } as any,
      events,
      service,
      notifications,
      service,
    );
    await sync.refreshIfStale('o1');
    await sync.refreshIfStale('o1'); // throttled
    expect(provider.getShipmentTrackingByAwb).toHaveBeenCalledTimes(1);
    expect(prisma.order.updateMany.mock.calls[0][0].data.orderStatus).toBe(
      OrderStatusEnum.RTO_IN_TRANSIT,
    );
  });
});

describe('ShippingService provider selection', () => {
  const make = (values: Record<string, string>, delhivery = true) => {
    const cfg = config(values);
    const ekart: any = { providerName: 'EKART', isConfigured: () => true };
    const dlv: any = { providerName: 'DELHIVERY', isConfigured: () => delhivery };
    const none: any = { providerName: 'UNCONFIGURED' };
    return new ShippingService({} as any, cfg, none, {} as any, ekart, undefined, dlv);
  };

  it('honours SHIPPING_PROVIDER and prefers Delhivery when unset', () => {
    expect(make({}).getShippingProvider().providerName).toBe('DELHIVERY');
    expect(
      make({ SHIPPING_PROVIDER: 'EKART' }).getShippingProvider().providerName,
    ).toBe('EKART');
  });

  it('does not silently fall back when the chosen courier is unconfigured', () => {
    expect(
      make({ SHIPPING_PROVIDER: 'DELHIVERY' }, false).getShippingProvider()
        .providerName,
    ).toBe('UNCONFIGURED');
  });

  it('keeps old Ekart shipments on Ekart after the switch', () => {
    const service = make({ DELHIVERY_PICKUP_LOCATION: 'WH' });
    expect(
      service.getProviderForShipment({ courierPartner: 'Ekart' }).providerName,
    ).toBe('EKART');
    expect(service.resolveConfiguredPickupLocation()).toBe('WH');
  });
});

describe('ShippingModule wiring', () => {
  it('resolves every provider and serves the webhook route', async () => {
    const module = await Test.createTestingModule({
      controllers: Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, ShippingModule),
      providers: [
        ...Reflect.getMetadata(MODULE_METADATA.PROVIDERS, ShippingModule),
        {
          provide: ConfigService,
          useValue: config({
            DELHIVERY_API_KEY: 'key',
            DELHIVERY_WEBHOOK_SECRET: 'sekret',
          }),
        },
      ],
    })
      .useMocker(() => ({}))
      .compile();
    expect(module.get(ShippingController)['trackingSync']).toBeInstanceOf(
      ShipmentTrackingSyncService,
    );
    expect(module.get(ShippingService).getShippingProvider().providerName).toBe(
      'DELHIVERY',
    );

    const app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
    const url = '/shipping/webhook/delhivery';
    await request(app.getHttpServer()).post(url).send({}).expect(401);
    await request(app.getHttpServer())
      .post(url)
      .set('Authorization', 'Bearer sekret')
      .send({})
      .expect(200);
    await app.close();
  });
});
