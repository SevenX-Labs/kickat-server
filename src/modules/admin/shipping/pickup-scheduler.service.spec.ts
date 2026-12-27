import { istClock, pickupAlert, PickupSchedulerService } from './pickup-scheduler.service';

const ist = (text: string) => new Date(`${text}+05:30`);

function setup(options: { settings?: any; waiting?: number; claimed?: number; retried?: number } = {}) {
  const orders = Array.from({ length: options.waiting ?? 2 }, (_, i) => ({
    id: `o${i}`,
    trackingNumber: `awb${i}`,
  }));
  const prisma: any = {
    order: {
      findMany: jest.fn().mockResolvedValue(orders),
      count: jest.fn().mockResolvedValue(orders.length),
    },
    pickupRequest: {
      createMany: jest.fn().mockResolvedValue({ count: options.claimed ?? 1 }),
      updateMany: jest.fn().mockResolvedValue({ count: options.retried ?? 0 }),
      update: jest.fn(),
      upsert: jest.fn(),
      findUnique: jest.fn().mockResolvedValue(null),
    },
  };
  const settings: any = {
    getDeliverySettingsRaw: async () => ({
      autoPickupEnabled: true,
      autoPickupTime: '14:00',
      autoPickupSkipSunday: true,
      ...options.settings,
    }),
  };
  const shipping: any = {
    getShippingProvider: () => ({ providerName: 'DELHIVERY' }),
    requestPickup: jest.fn().mockResolvedValue({ success: true, data: { pickupId: '77' } }),
  };
  const events: any = { recordEvents: jest.fn().mockResolvedValue(1) };
  const notifications: any = { alertAdmins: jest.fn().mockResolvedValue(undefined) };
  return {
    prisma, shipping, events, notifications,
    service: new PickupSchedulerService(prisma, settings, shipping, events, notifications),
  };
}

// 25 Dec 2026 is a Friday, 27 Dec a Sunday.
describe('PickupSchedulerService', () => {
  it('uses the Indian calendar date', () => {
    expect(istClock(ist('2026-12-26T00:30:00'))).toMatchObject({
      date: '2026-12-26',
      minutes: 30,
      midnight: ist('2026-12-26T00:00:00'),
    });
  });

  it('requests one pickup for every parcel booked before 6 AM', async () => {
    const { service, prisma, shipping, events } = setup();
    expect(await service.requestTodaysPickup(ist('2026-12-26T06:00:01'))).toBe('SCHEDULED');
    expect(prisma.order.findMany.mock.calls[0][0].where.createdAt.lt).toEqual(
      ist('2026-12-26T06:00:00'),
    );
    expect(shipping.requestPickup).toHaveBeenCalledTimes(1);
    expect(shipping.requestPickup).toHaveBeenCalledWith({
      pickupDate: '2026-12-26',
      pickupTime: '14:00:00',
      expectedPackageCount: 2,
    });
    expect(events.recordEvents).toHaveBeenCalledTimes(2);
    expect(events.recordEvents.mock.calls[0][1][0].description).toContain('after 2:00 PM');
  });

  it.each([
    ['late in the evening', '2026-12-25T23:00:00', {}],
    ['before the cutoff', '2026-12-26T05:50:00', {}],
    ['after the pickup time', '2026-12-26T14:00:00', {}],
    ['on Sunday', '2026-12-27T08:00:00', {}],
    ['when switched off', '2026-12-26T08:00:00', { settings: { autoPickupEnabled: false } }],
    ['with nothing to collect', '2026-12-26T08:00:00', { waiting: 0 }],
    ['when today is already requested', '2026-12-26T08:00:00', { claimed: 0 }],
  ])('does not request %s', async (_name, at, options) => {
    const { service, shipping } = setup(options);
    expect(await service.requestTodaysPickup(ist(at))).toBeNull();
    expect(shipping.requestPickup).not.toHaveBeenCalled();
  });

  it('collects on Sunday when allowed, and retries a failed request', async () => {
    const { service } = setup({ settings: { autoPickupSkipSunday: false }, claimed: 0, retried: 1 });
    expect(await service.requestTodaysPickup(ist('2026-12-27T08:00:00'))).toBe('SCHEDULED');
  });

  it.each([
    ['Delhivery API error [500]', 'FAILED'],
    ['Delhivery did not schedule the pickup: {"pr_exist":true}', 'EXISTING'],
  ])('records "%s" as %s without telling the customer', async (message, status) => {
    const { service, prisma, shipping, events, notifications } = setup();
    shipping.requestPickup.mockRejectedValue(new Error(message));
    expect(await service.requestTodaysPickup(ist('2026-12-26T08:00:00'))).toBe(status);
    expect(prisma.pickupRequest.update.mock.calls[0][0].data).toMatchObject({ status, message });
    expect(events.recordEvents).not.toHaveBeenCalled();
    expect(notifications.alertAdmins).toHaveBeenCalledTimes(status === 'FAILED' ? 1 : 0);
  });

  it('names the wallet balance when that is why Delhivery refused', () => {
    const alert = pickupAlert(
      '2026-12-26',
      1,
      'Delhivery API error [400] on /fm/request/new/: {"prepaid":"Client wallet balance is -31.7 which is less than 500.0"}',
    );
    expect(alert.key).toBe('delhivery_wallet_2026-12-26');
    expect(alert.message).toContain('balance is ₹-31.7. It must be at least ₹500.');
    expect(pickupAlert('2026-12-26', 1, 'timeout').key).toBe('pickup_failed_2026-12-26');
  });

  it.each([
    ['2026-12-25T21:00:00', 'Sat'],
    ['2026-12-26T00:30:00', 'Sat'],
    ['2026-12-26T22:00:00', 'Mon'],
  ])('plans the next pickup for an order at %s on %s', async (at, day) => {
    const { data } = await setup().service.getPlan(ist(at));
    expect(data.next).toMatch(new RegExp(`^${day}.*after 2:00 PM$`));
  });

  it('keeps a manual pickup successful even if saving it fails', async () => {
    const { service, prisma } = setup();
    prisma.pickupRequest.upsert.mockRejectedValue(new Error('db down'));
    const res = await service.requestManually({
      pickupDate: '2026-12-26', pickupTime: '14:00:00', expectedPackageCount: 1,
    });
    expect(res.data.pickupId).toBe('77');
  });
});
