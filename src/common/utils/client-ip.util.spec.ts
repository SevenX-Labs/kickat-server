import { clientIp, ipForLimits } from './client-ip.util';

const request = (headers: Record<string, string>, remoteAddress = '10.0.0.1') => ({
  headers,
  socket: { remoteAddress },
});

describe('clientIp', () => {
  const before = process.env.RENDER;
  afterEach(() => {
    if (before === undefined) delete process.env.RENDER;
    else process.env.RENDER = before;
  });

  it('uses the address that the hosting proxy sets', () => {
    process.env.RENDER = 'true';
    expect(clientIp(request({ 'cf-connecting-ip': '203.0.113.1', 'x-forwarded-for': '1.1.1.1' }))).toBe('203.0.113.1');
    expect(clientIp(request({ 'true-client-ip': '203.0.113.2' }))).toBe('203.0.113.2');
  });

  it('never uses headers that a visitor can fake', () => {
    process.env.RENDER = 'true';
    expect(clientIp(request({ 'x-forwarded-for': '1.1.1.1', 'x-real-ip': '1.1.1.1' }))).toBe('10.0.0.1');
    delete process.env.RENDER;
    expect(clientIp(request({ 'cf-connecting-ip': '1.1.1.1', 'true-client-ip': '1.1.1.1' }))).toBe('10.0.0.1');
  });

  it('counts an IPv6 customer by network, and IPv4 by address', () => {
    delete process.env.RENDER;
    const key = (ip: string) => ipForLimits(request({}, ip));
    expect(key('2409:4042:1:2:aaaa::1')).toBe('2409:4042:1:2::/64');
    expect(key('2409:4042:1:2:bbbb:1:2:3')).toBe('2409:4042:1:2::/64');
    expect(key('2409:4042:1:3::1')).toBe('2409:4042:1:3::/64');
    expect(key('::1')).toBe('0:0:0:0::/64');
    expect(key('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(key('203.0.113.9')).toBe('203.0.113.9');
  });
});
