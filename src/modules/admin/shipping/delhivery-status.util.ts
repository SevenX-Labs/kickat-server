import { parseProviderTimestamp } from './tracking-events.util';

/**
 * Delhivery reports a (StatusType, Status) pair and the status text alone is
 * ambiguous: "Dispatched" is out-for-delivery under UD, out-for-pickup under PP
 * and part of the return leg under RT, while DL covers both "Delivered" and
 * "RTO". This maps the pair to the canonical labels used by the shared tracking
 * helpers, so webhook and polled scans always produce identical events.
 *
 * UD = forward, RT = return to origin, DL = terminal, PP/PU = reverse pickup
 * before/after collection, CN = cancelled reverse pickup.
 *
 * A forward shipment cancelled before collection has no status of its own: it
 * is "Not Picked" with a remark such as "Order cancelled by merchant/shipper".
 * "Not Picked" with any other remark is just a missed pickup.
 */
export function mapDelhiveryStatus(
  status?: string | null,
  statusType?: string | null,
  remark?: string | null,
): string | null {
  const raw = String(status ?? '').trim();
  if (!raw) return null;
  const key = raw.toLowerCase().replace(/[^a-z]/g, '');
  const type = String(statusType ?? '')
    .trim()
    .toUpperCase();

  if (type === 'CN') return 'CANCELLED';
  if (type === 'RT') {
    return key === 'dispatched' ? 'RTO OUT FOR DELIVERY' : 'RTO IN TRANSIT';
  }
  if (type === 'PP') {
    return key === 'dispatched' ? 'OUT FOR PICKUP' : 'PICKUP SCHEDULED';
  }
  if (type === 'PU') return 'IN TRANSIT';

  switch (key) {
    case 'rto':
      return 'RTO DELIVERED';
    case 'delivered':
    case 'dto':
      return 'DELIVERED';
    case 'manifested':
      return 'MANIFESTED';
    case 'notpicked':
      return /cancel/i.test(String(remark ?? ''))
        ? 'CANCELLED'
        : 'NOT PICKED';
    case 'intransit':
      return 'IN TRANSIT';
    case 'pending':
      return 'REACHED AT DESTINATION';
    case 'dispatched':
      return 'OUT FOR DELIVERY';
    default:
      return raw.toUpperCase();
  }
}

/** Delhivery timestamps are zone-less IST. Milliseconds are dropped. */
export function delhiveryTimeMs(value: unknown): number | null {
  return parseProviderTimestamp(value)?.getTime() ?? null;
}
