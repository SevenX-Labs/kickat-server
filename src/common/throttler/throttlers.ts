import { days, hours, minutes } from '@nestjs/throttler';

/**
 * Requests allowed for one customer. Guests are counted by network, see GUESTS_PER_NETWORK.
 *
 * The otp-* limits are for a whole network, where many customers can share one address. What
 * one phone number or email address may receive is limited much more tightly in OtpService.
 */
export const THROTTLERS = [
  { name: 'default', ttl: minutes(1), limit: 120 },
  { name: 'otp-send-short', ttl: minutes(10), limit: 30 },
  { name: 'otp-send-long', ttl: hours(1), limit: 100 },
  { name: 'otp-send-day', ttl: days(1), limit: 300 },
  { name: 'otp-verify', ttl: hours(1), limit: 300 },
  { name: 'search', ttl: minutes(1), limit: 30 },
  { name: 'search-suggestions', ttl: minutes(1), limit: 30 },
  { name: 'products', ttl: minutes(1), limit: 60 },
  { name: 'delivery-estimate', ttl: minutes(1), limit: 30 },
  { name: 'cart', ttl: minutes(1), limit: 120 },
  { name: 'guest-cart', ttl: minutes(1), limit: 20 },
  { name: 'wishlist', ttl: minutes(1), limit: 120 },
  { name: 'orders', ttl: minutes(1), limit: 60 },
  { name: 'address-read', ttl: minutes(1), limit: 60 },
  { name: 'address-mutation', ttl: minutes(1), limit: 30 },
  { name: 'checkout', ttl: minutes(1), limit: 20 },
  { name: 'payment-create', ttl: minutes(1), limit: 20 },
  { name: 'payment-verify', ttl: minutes(1), limit: 30 },
  { name: 'reviews-helpful', ttl: minutes(1), limit: 20 },
  { name: 'coupon-apply', ttl: minutes(1), limit: 15 },
  { name: 'coupon-list', ttl: minutes(1), limit: 60 },
];

/**
 * Mobile networks put many customers behind one address. A guest ID cannot tell them apart,
 * because anyone can make up a new one, so a network gets the allowance of several guests.
 */
export const GUESTS_PER_NETWORK = 5;
