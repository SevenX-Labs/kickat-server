import { isOriginAllowed, parseOriginList } from './cors.util';

describe('cors.util', () => {
  it.each([
    'https://kickat.in',
    'https://www.kickat.in',
    'https://admin.kickat.in',
    'https://kickat.co.in',
  ])('allows first-party origin %s in production', (origin) => {
    expect(isOriginAllowed(origin, [], true)).toBe(true);
  });

  it.each([
    'https://attacker.vercel.app',
    'https://kickat-client.vercel.app',
    'https://attacker.onrender.com',
    'https://evil-kickat.in',
    'https://kickat.in.evil.com',
    'http://kickat.in',
    'http://localhost:3000',
    'null',
  ])('rejects %s in production', (origin) => {
    expect(isOriginAllowed(origin, [], true)).toBe(false);
  });

  it('allows loopback only outside production', () => {
    expect(isOriginAllowed('http://localhost:3000', [], false)).toBe(true);
    expect(isOriginAllowed('http://127.0.0.1:5173', [], false)).toBe(true);
  });

  it('allows exact origins configured through the environment', () => {
    const configured = parseOriginList(
      'https://preview-1.vercel.app/, https://a.example',
      'https://b.example\nhttps://c.example',
    );
    expect(configured).toEqual([
      'https://preview-1.vercel.app',
      'https://a.example',
      'https://b.example',
      'https://c.example',
    ]);
    expect(isOriginAllowed('https://preview-1.vercel.app', configured, true)).toBe(true);
    expect(isOriginAllowed('https://preview-2.vercel.app', configured, true)).toBe(false);
  });
});
