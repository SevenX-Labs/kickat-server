import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { classifyCourierCancelError } from '../../../orders/order-cancellation.util';
import { delhiveryTimeMs, DELHIVERY_FAILED_PICKUP,
  DELHIVERY_NOT_RECEIVED,
  mapDelhiveryStatus } from '../delhivery-status.util';
import { buildCourierTrackingUrl } from '../tracking-events.util';
import {
  AssignAwbParams,
  AssignAwbResult,
  AvailableCourier,
  CreateReturnPickupParams,
  CreateShipmentParams,
  CreateShipmentResult,
  PickupRequestParams,
  ReturnPickupResult,
  ReturnStatusUpdate,
  ReturnTrackingResult,
  ServiceabilityQueryParams,
  ShipmentTrackingResult,
  ShippingProvider,
} from './shipping-provider.interface';

const PHONE_REGEX = /^[6-9]\d{9}$/;
const PINCODE_REGEX = /^[1-9]\d{5}$/;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface DelhiveryServiceability {
  isServiceable: boolean;
  pincode: string;
  codAvailable: boolean;
  prepaidAvailable: boolean;
  estimatedDeliveryDays?: number;
  estimatedDeliveryDate?: string;
  courierGroup?: string;
}

/** Delhivery rejects these characters anywhere in a manifest payload. */
function clean(value: unknown, max = 250): string {
  return String(value ?? '')
    .replace(/[&#%;\\"'<>\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function toText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) {
    return value.map(toText).filter(Boolean).join('; ');
  }
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/** YYYY-MM-DD in IST, independent of the server's timezone. */
function istDate(ms: number): string {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}

@Injectable()
export class DelhiveryProvider implements ShippingProvider {
  readonly providerName = 'DELHIVERY';
  private readonly logger = new Logger(DelhiveryProvider.name);
  private readonly timeoutMs = 15000;

  constructor(private readonly configService: ConfigService) {}

  isConfigured(): boolean {
    return Boolean(this.env('DELHIVERY_API_KEY'));
  }

  private env(key: string): string {
    return (this.configService.get<string>(key, '') || '').trim();
  }

  private getBaseUrl(): string {
    return (
      this.env('DELHIVERY_BASE_URL') || 'https://track.delhivery.com'
    ).replace(/\/+$/, '');
  }

  private getServiceMode(): 'Surface' | 'Express' {
    return this.env('DELHIVERY_DEFAULT_SERVICE').toUpperCase() === 'EXPRESS'
      ? 'Express'
      : 'Surface';
  }

  private async request(
    path: string,
    options: { method?: string; body?: string; contentType?: string } = {},
  ): Promise<any> {
    const endpoint = path.split('?')[0];
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${this.getBaseUrl()}${path}`, {
        method: options.method || 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Token ${this.env('DELHIVERY_API_KEY')}`,
          ...(options.body
            ? { 'Content-Type': options.contentType || 'application/json' }
            : {}),
        },
        body: options.body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await response.text();
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      this.logger.error(`Delhivery request to ${endpoint} failed: ${detail}`);
      throw new Error(`Could not reach Delhivery (${endpoint}): ${detail}`);
    }

    if (!response.ok) {
      const hint =
        response.status === 401
          ? 'authentication or warehouse name rejected; check DELHIVERY_API_KEY, DELHIVERY_BASE_URL and DELHIVERY_PICKUP_LOCATION. '
          : '';
      const message = `Delhivery API error [${response.status}] on ${endpoint}: ${hint}${text.slice(0, 300)}`;
      this.logger.error(message);
      throw new Error(message);
    }

    try {
      return JSON.parse(text);
    } catch {
      throw new Error(
        `Delhivery returned an unreadable response on ${endpoint}: ${text.slice(0, 200)}`,
      );
    }
  }

  // --- Serviceability ---

  async checkServiceability(
    params: ServiceabilityQueryParams,
  ): Promise<DelhiveryServiceability> {
    const pincode = String(params.deliveryPostcode || '').trim();
    const unavailable: DelhiveryServiceability = {
      isServiceable: false,
      pincode,
      codAvailable: false,
      prepaidAvailable: false,
    };
    if (!PINCODE_REGEX.test(pincode)) return unavailable;

    const [pinResult, days] = await Promise.all([
      this.request(
        `/c/api/pin-codes/json/?filter_codes=${encodeURIComponent(pincode)}`,
      ),
      this.getTransitDays(params.pickupPostcode, pincode),
    ]);

    if (!Array.isArray(pinResult?.delivery_codes)) {
      throw new Error('Delhivery returned an unexpected pincode response');
    }

    const postal = pinResult.delivery_codes
      .map((entry: any) => entry?.postal_code)
      .find((entry: any) => String(entry?.pin) === pincode);
    if (!postal) return unavailable;

    const yes = (value: unknown) => String(value).toUpperCase() === 'Y';
    const embargoed = /embargo/i.test(toText(postal.remarks));
    const prepaidAvailable = yes(postal.pre_paid) && !embargoed;
    const codAvailable = yes(postal.cod) && !embargoed;
    // Checkout assumes prepaid works wherever delivery does.
    if (!prepaidAvailable) return unavailable;

    return {
      isServiceable: true,
      pincode,
      codAvailable,
      prepaidAvailable,
      ...(days
        ? {
            estimatedDeliveryDays: days,
            estimatedDeliveryDate: istDate(Date.now() + days * DAY_MS),
          }
        : {}),
      courierGroup: `Delhivery ${this.getServiceMode()}`,
    };
  }

  /** ETA is informational: a failure here must never block serviceability. */
  private async getTransitDays(
    origin: string,
    destination: string,
  ): Promise<number | undefined> {
    if (!PINCODE_REGEX.test(String(origin || ''))) return undefined;
    try {
      const query = new URLSearchParams({
        origin_pin: origin,
        destination_pin: destination,
        mot: this.getServiceMode() === 'Express' ? 'E' : 'S',
        pdt: 'B2C',
      });
      const res = await this.request(`/api/dc/expected_tat?${query}`);
      const days = Math.ceil(Number(res?.data?.tat ?? res?.tat));
      return days > 0 ? days : undefined;
    } catch {
      return undefined; // already logged by request()
    }
  }

  async getRecommendedCourier(
    params: ServiceabilityQueryParams,
  ): Promise<AvailableCourier | null> {
    const check = await this.checkServiceability(params);
    if (params.cod ? !check.codAvailable : !check.prepaidAvailable) return null;
    return {
      courierCompanyId: 'delhivery',
      courierName: 'Delhivery',
      etd: check.estimatedDeliveryDate,
      isRecommended: true,
    };
  }

  getPickupLocationPincode(_pickupLocation: string): Promise<string | null> {
    const pincode = this.env('DELHIVERY_PICKUP_PINCODE');
    return Promise.resolve(PINCODE_REGEX.test(pincode) ? pincode : null);
  }

  // --- Forward shipment ---

  private buildConsignee(address: {
    name?: string | null;
    phone?: string | null;
    houseFlat: string;
    buildingStreet: string;
    landmark?: string | null;
    city: string;
    state: string;
    pincode: string;
  }) {
    const name = clean(address.name, 100);
    const phone = String(address.phone || '')
      .replace(/\D/g, '')
      .slice(-10);
    const add = clean(
      [address.houseFlat, address.buildingStreet, address.landmark]
        .filter(Boolean)
        .join(', '),
    );

    if (!name) throw new Error('Customer name is required for Delhivery.');
    if (!PHONE_REGEX.test(phone)) {
      throw new Error(
        'A valid 10-digit Indian phone number is required for Delhivery.',
      );
    }
    if (!add || !address.city || !address.state) {
      throw new Error('A complete address is required for Delhivery.');
    }
    if (!PINCODE_REGEX.test(String(address.pincode || '').trim())) {
      throw new Error('A valid 6-digit pincode is required for Delhivery.');
    }

    return {
      name,
      phone,
      add,
      pin: String(address.pincode).trim(),
      city: clean(address.city, 60),
      state: clean(address.state, 60),
      country: 'India',
    };
  }

  private async manifest(
    shipment: Record<string, unknown>,
    pickupLocation: string,
  ): Promise<string> {
    if (!pickupLocation) {
      throw new Error('DELHIVERY_PICKUP_LOCATION is not configured.');
    }

    const data = JSON.stringify({
      shipments: [shipment],
      pickup_location: { name: pickupLocation },
    });
    const res = await this.request('/api/cmu/create.json', {
      method: 'POST',
      contentType: 'application/x-www-form-urlencoded',
      body: `format=json&data=${encodeURIComponent(data)}`,
    });

    const pkg = res?.packages?.[0];
    const waybill = toText(pkg?.waybill).trim();
    if (waybill && String(pkg?.status).toLowerCase() === 'success') {
      return waybill;
    }

    const reason =
      [toText(pkg?.remarks), toText(res?.rmk), toText(res?.error)]
        .filter((part) => part && part !== 'true' && part !== 'false')
        .join(' - ') || 'no reason given';

    // An earlier attempt may have reached Delhivery although we never saw the
    // reply. Adopt that shipment instead of leaving the order stuck.
    if (/duplicate/i.test(reason)) {
      const existing = await this.findActiveWaybill(String(shipment.order));
      if (existing) {
        this.logger.warn(
          `Order ${String(shipment.order)} already exists at Delhivery; reusing waybill ${existing}.`,
        );
        return existing;
      }
    }

    throw new Error(`Delhivery rejected the shipment: ${reason}`);
  }

  private async findActiveWaybill(reference: string): Promise<string | null> {
    const res = await this.request(
      `/api/v1/packages/json/?ref_ids=${encodeURIComponent(reference)}`,
    );
    for (const entry of res?.ShipmentData || []) {
      const shipment = entry?.Shipment;
      const type = String(shipment?.Status?.StatusType || '').toUpperCase();
      if (
        shipment?.AWB &&
        String(shipment.ReferenceNo) === reference &&
        (type === 'UD' || type === 'PP')
      ) {
        return String(shipment.AWB);
      }
    }
    return null;
  }

  async createShipment(
    params: CreateShipmentParams,
  ): Promise<CreateShipmentResult> {
    const consignee = this.buildConsignee({
      ...params.shippingAddress,
      name: params.customer.name || params.shippingAddress.name,
      phone: params.customer.phone || params.shippingAddress.phone,
    });
    const isCod = params.paymentMethod?.toUpperCase() === 'COD';
    const pack = params.packageDetails || {};
    const orderDate = params.orderDate
      ? new Date(params.orderDate).getTime()
      : Date.now();

    const waybill = await this.manifest(
      {
        ...consignee,
        order: params.orderNumber,
        order_date: istDate(orderDate),
        payment_mode: isCod ? 'COD' : 'Prepaid',
        cod_amount: isCod ? params.grandTotal : 0,
        total_amount: params.grandTotal,
        products_desc:
          clean(
            params.items
              .map((i) => `${i.productName} (x${i.quantity})`)
              .join(', '),
          ) || 'KickAt order',
        quantity: String(
          params.items.reduce((sum, i) => sum + (i.quantity || 1), 0) || 1,
        ),
        weight: Math.max(1, Math.round((pack.weight || 0.5) * 1000)), // grams
        ...(pack.length && pack.breadth && pack.height
          ? {
              shipment_length: pack.length,
              shipment_width: pack.breadth,
              shipment_height: pack.height,
            }
          : {}),
        shipping_mode: this.getServiceMode(),
        ...this.sellerFields(params.orderNumber),
      },
      params.pickupLocation || this.env('DELHIVERY_PICKUP_LOCATION'),
    );

    this.logger.log(
      `Delhivery shipment created for order ${params.orderNumber}: waybill=${waybill}.`,
    );
    return {
      isConfigured: true,
      providerName: this.providerName,
      orderId: params.orderNumber,
      shipmentId: waybill,
      awbCode: waybill,
      courierName: 'Delhivery',
      status: 'Success',
      message: 'Delhivery shipment created successfully',
    };
  }

  /** Seller identity is the same business regardless of the courier used. */
  private sellerFields(invoice: string): Record<string, string> {
    const pick = (suffix: string) =>
      this.env(`DELHIVERY_SELLER_${suffix}`) ||
      this.env(`EKART_SELLER_${suffix}`);
    const name = clean(pick('NAME'), 100);
    const address = clean(pick('ADDRESS'));
    const gstin = clean(pick('GSTIN'), 20);
    return {
      seller_inv: invoice,
      ...(name ? { seller_name: name } : {}),
      ...(address ? { seller_add: address } : {}),
      ...(gstin ? { seller_gst_tin: gstin } : {}),
    };
  }

  assignAwb(params: AssignAwbParams): Promise<AssignAwbResult> {
    // Delhivery issues the waybill while creating the shipment.
    return Promise.resolve({
      isSuccess: true,
      awbCode: String(params.shipmentId),
      courierName: 'Delhivery',
      courierCompanyId: 'delhivery',
      shipmentId: params.shipmentId,
      message: 'Delhivery waybill assigned during shipment creation.',
    });
  }

  async cancelShipment(params: {
    shiprocketOrderId?: string | null;
    shiprocketShipmentId?: string | null;
    collected?: boolean;
  }): Promise<{
    success: boolean;
    message: string;
    cancelOutcome?:
      | 'CANCELLED'
      | 'RTO_REQUESTED'
      | 'ALREADY_PICKED_UP'
      | 'OUT_FOR_DELIVERY'
      | 'DELIVERED'
      | 'UNSUPPORTED'
      | 'MANUAL_REQUIRED'
      | 'TRANSIENT_ERROR'
      | 'REJECTED';
  }> {
    const waybill = (params.shiprocketShipmentId || '').trim();
    if (!waybill) {
      return {
        success: false,
        message: 'No Delhivery waybill to cancel',
        cancelOutcome: 'REJECTED',
      };
    }
    const res = await this.request('/api/p/edit', {
      method: 'POST',
      body: JSON.stringify({ waybill, cancellation: 'true' }),
    });
    const success = String(res?.status).toLowerCase() === 'true';
    const detail = toText(res?.remark || res?.error) || 'no reason given';
    return {
      success,
      cancelOutcome: success
        ? params.collected
          ? 'RTO_REQUESTED'
          : 'CANCELLED'
        : classifyCourierCancelError(detail),
      message: success
        ? params.collected
          ? `Delhivery recall / RTO requested for ${waybill}`
          : `Delhivery shipment ${waybill} cancelled successfully`
        : `Delhivery did not cancel ${waybill}: ${detail}`,
    };
  }

  async getShippingLabelUrl(awb: string): Promise<string> {
    const res = await this.request(
      `/api/p/packing_slip?wbns=${encodeURIComponent(awb)}&pdf=true`,
    );
    const url = String(res?.packages?.[0]?.pdf_download_link || '');
    if (!url.startsWith('https://')) {
      throw new Error(`Delhivery has no label available for waybill ${awb}`);
    }
    return url;
  }

  async requestPickup(
    params: PickupRequestParams,
  ): Promise<{ pickupId: string }> {
    const res = await this.request('/fm/request/new/', {
      method: 'POST',
      body: JSON.stringify({
        pickup_date: params.pickupDate,
        pickup_time: params.pickupTime,
        pickup_location: params.pickupLocation,
        expected_package_count: params.expectedPackageCount,
      }),
    });
    if (!res?.pickup_id) {
      throw new Error(
        `Delhivery did not schedule the pickup: ${toText(res).slice(0, 300)}`,
      );
    }
    return { pickupId: String(res.pickup_id) };
  }

  // --- Tracking ---

  private async fetchShipment(awb: string): Promise<any> {
    const res = await this.request(
      `/api/v1/packages/json/?waybill=${encodeURIComponent(awb)}`,
    );
    // Unknown or freshly manifested waybills come back without ShipmentData.
    return res?.ShipmentData?.[0]?.Shipment ?? null;
  }

  /** Newest first, in the shape parseProviderScan() understands. */
  private toActivities(shipment: any) {
    const scans: any[] = (shipment?.Scans || []).map((s: any) => {
      const detail = s?.ScanDetail || {};
      return {
        status: detail.Scan,
        type: detail.ScanType,
        at: detail.StatusDateTime || detail.ScanDateTime,
        location: detail.ScannedLocation,
        note: detail.Instructions,
        code: detail.StatusCode,
      };
    });
    const latest = shipment?.Status;
    if (latest?.Status) {
      scans.push({
        status: latest.Status,
        type: latest.StatusType,
        at: latest.StatusDateTime,
        location: latest.StatusLocation,
        note: latest.Instructions,
        code: latest.StatusCode,
      });
    }

    // Without a failed pickup before it, "not received" is a cancellation by the
    // seller. After failed pickups Delhivery gave up by itself: the customer
    // still wants the order, so it is left for the seller to rebook or cancel.
    const pickupFailed = scans.some((scan) =>
      DELHIVERY_FAILED_PICKUP.test(String(scan.code ?? '')),
    );

    const seen = new Set<string>();
    return scans
      .map((scan) => {
        const cancelledBySeller =
          String(scan.code ?? '').toUpperCase() === DELHIVERY_NOT_RECEIVED &&
          !pickupFailed;
        return {
          label: cancelledBySeller
            ? 'CANCELLED'
            : mapDelhiveryStatus(scan.status, scan.type, scan.note, scan.code),
          at: delhiveryTimeMs(scan.at),
          location: scan.location || null,
          note: cancelledBySeller
            ? 'Shipment cancelled before pickup'
            : scan.note || null,
        };
      })
      .filter((scan) => {
        const key = `${scan.label}|${scan.at}`;
        if (!scan.label || scan.at === null || seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) => (b.at as number) - (a.at as number))
      .map((scan) => ({
        date: new Date(scan.at as number).toISOString(),
        status: scan.label as string,
        activity: scan.note,
        location: scan.location,
        'sr-status-label': scan.label as string,
      }));
  }

  async getShipmentTrackingByAwb(awb: string): Promise<ShipmentTrackingResult> {
    const waybill = String(awb || '').trim();
    if (!waybill) throw new Error('AWB is required to fetch tracking');

    const shipment = await this.fetchShipment(waybill);
    const etd = delhiveryTimeMs(
      shipment?.ExpectedDeliveryDate || shipment?.PromisedDeliveryDate,
    );
    const activities = this.toActivities(shipment);
    // A later scan can hide a cancellation in Status, so it is looked up in the
    // history. It only counts while the parcel is still uncollected: a parcel
    // that is moving must never be cancelled and refunded.
    const topStatus = mapDelhiveryStatus(
      shipment?.Status?.Status,
      shipment?.Status?.StatusType,
      shipment?.Status?.Instructions,
      shipment?.Status?.StatusCode,
    );
    const cancelled = ['MANIFESTED', 'NOT PICKED', 'CANCELLED'].includes(
      topStatus ?? '',
    )
      ? activities.find((a) => a.status === 'CANCELLED')
      : undefined;
    return {
      awb: waybill,
      activities,
      currentStatus: cancelled ? 'CANCELLED' : topStatus,
      etd: etd ? new Date(etd).toISOString() : null,
      trackUrl: buildCourierTrackingUrl('Delhivery', waybill),
      latestStatusPayload: shipment?.Status
        ? {
            Shipment: {
              AWB: waybill,
              ReferenceNo: shipment.ReferenceNo,
              Status: cancelled
                ? {
                    Status: 'Cancelled',
                    StatusType: 'UD',
                    StatusDateTime: cancelled.date,
                    StatusLocation: cancelled.location,
                    Instructions: cancelled.activity,
                  }
                : shipment.Status,
            },
          }
        : null,
    };
  }

  // --- Returns ---

  async createReturnPickup(
    params: CreateReturnPickupParams,
  ): Promise<ReturnPickupResult> {
    const waybill = await this.manifest(
      {
        ...this.buildConsignee(params.pickupAddress),
        order: `RET-${params.orderNumber}-${params.returnId.slice(0, 8)}`,
        order_date: istDate(Date.now()),
        payment_mode: 'Pickup',
        cod_amount: 0,
        total_amount: 1,
        products_desc:
          clean(
            params.items
              .map((i) => `${i.productName} (x${i.quantity})`)
              .join(', '),
          ) || 'KickAt return',
        quantity: String(
          params.items.reduce((sum, i) => sum + (i.quantity || 1), 0) || 1,
        ),
        weight: 500,
        shipping_mode: this.getServiceMode(),
        ...this.sellerFields(params.orderNumber),
      },
      this.env('DELHIVERY_PICKUP_LOCATION'),
    );
    return {
      isConfigured: true,
      providerName: this.providerName,
      pickupId: waybill,
      awbNumber: waybill,
      courierPartner: 'Delhivery',
      trackingUrl: buildCourierTrackingUrl('Delhivery', waybill),
      status: 'PICKUP_SCHEDULED',
      message: 'Delhivery return pickup scheduled successfully',
    };
  }

  async getReturnTracking(shipmentId: string): Promise<ReturnTrackingResult> {
    const tracking = await this.getShipmentTrackingByAwb(shipmentId);
    return {
      isConfigured: true,
      providerName: this.providerName,
      shipmentId: tracking.awb,
      currentStatus: tracking.currentStatus || 'UNKNOWN',
      checkpoints: [...tracking.activities].reverse().map((a) => ({
        status: a.status,
        location: a.location || undefined,
        timestamp: a.date,
        description: a.activity || undefined,
      })),
    };
  }

  async cancelReturnPickup(shipmentId?: string): Promise<boolean> {
    if (!shipmentId) return false;
    try {
      const res = await this.cancelShipment({
        shiprocketShipmentId: shipmentId,
      });
      return res.success;
    } catch {
      return false; // already logged by request()
    }
  }

  handleTrackingUpdate(): Promise<ReturnStatusUpdate> {
    return Promise.resolve({
      status: 'PENDING_INTEGRATION',
      notes: 'Delhivery tracking updates are handled by the webhook service.',
    });
  }
}
