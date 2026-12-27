import { isIP } from 'net';

/**
 * The visitor's address, from headers that a visitor cannot fake.
 *
 * On Render, Cloudflare always sets CF-Connecting-IP itself and refuses requests that bring
 * their own, and overwrites True-Client-IP. X-Forwarded-For keeps whatever the visitor sent, so
 * it is never used. Anywhere else no header can be trusted, only the connection itself.
 */
export function clientIp(req: Record<string, any> | undefined): string {
  const fromProxy = process.env.RENDER
    ? [req?.headers?.['cf-connecting-ip'], req?.headers?.['true-client-ip']]
    : [];
  const ip = [...fromProxy, req?.socket?.remoteAddress].find(
    (value) => typeof value === 'string' && isIP(value.trim()),
  );
  // Node writes IPv4 addresses as ::ffff:1.2.3.4 on a combined socket
  return ip ? ip.trim().toLowerCase().replace(/^::ffff:(?=\d+\.)/, '') : 'unknown';
}

/**
 * What an address is counted as. One IPv6 customer owns a whole /64 network and could take a
 * new address for every request, so the network is counted instead.
 */
export function networkOf(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const [head, tail] = ip.split('%')[0].split('::');
  const start = head ? head.split(':') : [];
  const end = tail ? tail.split(':') : [];
  const missing = tail === undefined ? 0 : 8 - start.length - end.length;
  const groups = [...start, ...Array<string>(Math.max(0, missing)).fill('0'), ...end];
  return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(':')}::/64`;
}

export function ipForLimits(req: Record<string, any> | undefined): string {
  return networkOf(clientIp(req));
}
