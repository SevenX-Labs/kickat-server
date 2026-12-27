import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { ThrottlerModule } from '@nestjs/throttler';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import {
  AppThrottlerGuard,
  EmailService,
  LruThrottlerStorage,
  OtpService,
  OtpSmsService,
  THROTTLERS,
} from '../../common';
import { AllExceptionsFilter } from '../../common/filters/all-exceptions.filter';
import { tooManyRequests } from '../../common/utils/too-many-requests.util';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';

describe('OTP limits per network', () => {
  let app: INestApplication;
  const otp = { create: jest.fn(), verify: jest.fn() };
  const sms = { sendOtpSms: jest.fn() };
  const before = process.env.RENDER;

  beforeEach(async () => {
    process.env.RENDER = 'true';
    otp.create.mockReset().mockResolvedValue('123456');
    otp.verify.mockReset().mockRejectedValue(new Error('not reached in these tests'));
    sms.sendOtpSms.mockReset().mockResolvedValue({ success: true });
    const module = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot({ throttlers: THROTTLERS, storage: new LruThrottlerStorage() })],
      controllers: [AuthController],
      providers: [
        AuthService,
        { provide: APP_GUARD, useClass: AppThrottlerGuard },
        { provide: OtpService, useValue: otp },
        { provide: OtpSmsService, useValue: sms },
        { provide: EmailService, useValue: { sendOtpEmail: jest.fn().mockResolvedValue(true) } },
        { provide: PrismaService, useValue: {} },
        { provide: JwtService, useValue: {} },
        { provide: ConfigService, useValue: { get: jest.fn() } },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalFilters(new AllExceptionsFilter());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
  });

  afterEach(async () => {
    await app.close();
    if (before === undefined) delete process.env.RENDER;
    else process.env.RENDER = before;
  });

  let phone = 9000000000;
  const send = (ip: string, headers: Record<string, string> = {}, path = '/auth/otp/send') =>
    request(app.getHttpServer())
      .post(path)
      .set({ 'cf-connecting-ip': ip, ...headers })
      .send(path.includes('email') ? { email: `u${phone++}@example.com` } : { phone: String(phone++) });
  const sendMany = async (count: number, ip: string) => {
    for (let i = 0; i < count; i++) expect((await send(ip)).status).toBe(200);
  };

  it('lets 30 customers of one mobile network log in within 10 minutes, then says how long to wait', async () => {
    await sendMany(30, '203.0.113.1');
    const res = await send('203.0.113.1');
    expect(res.status).toBe(429);
    expect(res.body.message).toBe('Too many requests. Please wait 10 minutes and try again.');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(sms.sendOtpSms).toHaveBeenCalledTimes(30);
    // Other networks are not affected
    expect((await send('203.0.113.2')).status).toBe(200);
  });

  it('cannot be reset with fake headers, guest IDs, other spellings or the email route', async () => {
    await sendMany(30, '203.0.113.1');
    const tricks: Array<[Record<string, string>, string?]> = [
      [{ 'x-forwarded-for': '1.2.3.4' }],
      [{ 'x-real-ip': '1.2.3.4' }],
      [{ 'x-guest-session-id': 'made-up' }],
      [{ authorization: 'Bearer made.up.token' }],
      [{}, '/AUTH/OTP/SEND'],
      [{}, '/auth/otp/send/'],
      [{}, '/auth/otp/send?guestSessionId=made-up'],
      [{}, '/auth/email-otp/send'],
    ];
    for (const [headers, path] of tricks) {
      expect((await send('203.0.113.1', headers, path)).status).toBe(429);
    }
  });

  it('shows the wait of a phone limit and sends no message', async () => {
    otp.create.mockRejectedValue(tooManyRequests(30));
    const res = await send('203.0.113.1');
    expect(res.status).toBe(429);
    expect(res.body.message).toBe('Please wait 30 seconds and try again.');
    expect(res.headers['retry-after']).toBe('30');
    expect(sms.sendOtpSms).not.toHaveBeenCalled();
  });

  it('counts checks apart from sends', async () => {
    await sendMany(30, '203.0.113.1');
    const res = await request(app.getHttpServer())
      .post('/auth/otp/verify')
      .set('cf-connecting-ip', '203.0.113.1')
      .send({ phone: '9876543210', otp: '123456' });
    expect(res.status).not.toBe(429);
  });
});
