import { Logger } from '@nestjs/common';
import { PrivateLogger } from './private-logger';

describe('PrivateLogger', () => {
  let output: string;
  const logger = new Logger('Test');

  beforeEach(() => {
    output = '';
    const keep = (text: any) => {
      output += text;
      return true;
    };
    jest.spyOn(process.stdout, 'write').mockImplementation(keep);
    jest.spyOn(process.stderr, 'write').mockImplementation(keep);
    Logger.overrideLogger(new PrivateLogger('', { colors: false }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    Logger.overrideLogger(['error']);
  });

  it.each([
    ['a phone number', 'sent to 9876543210', '9876543210'],
    ['a phone number with +91', 'sent to +919876543210.', '9876543210'],
    ['a spaced phone number', 'sent to +91 98765 43210', '98765 43210'],
    ['a phone number in a web address', 'GET /x?search=%2B919876543210', '9876543210'],
    ['a phone number in a path', 'GET /customers/9876543210/orders', '9876543210'],
    ['an email address', 'sent to rahul.k@example.com: failed', 'rahul.k@'],
    ['a login code', '[OTP] OTP: 123456', '123456'],
    ['a password', '{"password":"My Secret@1"}', 'Secret@1'],
    ['a reset token', "resetToken: '123e4567-e89b-42d3-a456-426614174000'", '123e4567'],
    ['a Google sign-in code', 'GET /api/v1/auth/callback/google?code=4/0AbCd&state=x 302', '0AbCd'],
    ['a login token', 'x eyJhbGciOi.eyJzdWIi.c2ln-x y', 'eyJhbGciOi'],
    ['an Authorization header', "{ authorization: 'Bearer abcdef123456' }", 'abcdef123456'],
    ['a database password', 'postgresql://user:pa55word@host/db', 'pa55word'],
    ['part of a broken request', `Unexpected token 'x', "{"pin":"99xx"}" is not valid JSON`, '99xx'],
  ])('hides %s', (_name, message, secret) => {
    logger.warn(message);
    expect(output).toContain('WARN');
    expect(output).not.toContain(secret);
  });

  it('hides private data in objects, errors and stack traces', () => {
    logger.error('Failed:', { to: 'rahul@example.com', nested: { apiKey: 'key_123', phone: '9876543210' } });
    logger.error('Failed', new Error('no account for rahul@example.com').stack);
    logger.error('Failed:', new Error('no account for 9876543210'));
    expect(output).not.toMatch(/rahul@|key_123|9876543210/);
    expect(output).toContain('no account for r***l@example.com');
  });

  it('keeps what is needed to follow a problem', () => {
    const lines = [
      'Order ORD-1766812345678-9876 (id=0b7f3c1e-6a52-4c3d-9f10-9876543210ab) cancelled',
      'Delhivery shipment 38061110000012 for pincode 416001, amount=₹1299.50',
      'GET /api/v1/categories/dog 200 - 12ms (User: anonymous)',
      'property code should not exist',
    ];
    lines.forEach((line) => logger.log(line));
    lines.forEach((line) => expect(output).toContain(line));
  });

  it('stays fast on a very long address', () => {
    const start = Date.now();
    for (const part of ['a', 'eyJ-', '?a', 'token=', '98765 ', 'a@a.']) {
      logger.log(part.repeat(16_384 / part.length));
    }
    expect(Date.now() - start).toBeLessThan(1000);
  });
});
