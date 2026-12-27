import { UnauthorizedException } from '@nestjs/common';
import { OtpType } from '@prisma/client';
import { EmailService, OtpService, OtpSmsService } from '../../common';
import { tooManyRequests } from '../../common/utils/too-many-requests.util';
import { PrismaService } from '../../prisma/prisma.service';
import { UsersService } from './users.service';

describe('Confirming a phone or email of an account', () => {
  const user = { id: 'user-1', phone: '9876543210', email: 'user@example.com' };
  const prisma = { user: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() } };
  const otp = { create: jest.fn(), verify: jest.fn() };
  const email = { sendOtpEmail: jest.fn() };
  const sms = { sendOtpSms: jest.fn() };
  const service = new UsersService(
    prisma as unknown as PrismaService,
    email as unknown as EmailService,
    otp as unknown as OtpService,
    sms as unknown as OtpSmsService,
  );

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.user.findUnique.mockResolvedValue(user);
    prisma.user.update.mockResolvedValue(user);
    otp.create.mockResolvedValue('123456');
    sms.sendOtpSms.mockResolvedValue({ success: true });
    email.sendOtpEmail.mockResolvedValue(true);
  });

  it('uses the same limits as the login, and sends the code', async () => {
    await service.sendMobileVerification(user.id, { phone: '+91 98765-43210' });
    expect(otp.create).toHaveBeenCalledWith('+919876543210', OtpType.SMS);
    expect(sms.sendOtpSms).toHaveBeenCalledWith('+919876543210', '123456');

    await service.sendEmailVerification(user.id, { email: 'USER@example.com' });
    expect(otp.create).toHaveBeenCalledWith('user@example.com', OtpType.EMAIL);
    expect(email.sendOtpEmail).toHaveBeenCalledWith('user@example.com', '123456');
  });

  it('sends nothing when the limit is reached', async () => {
    otp.create.mockRejectedValue(tooManyRequests(30));
    await expect(service.sendMobileVerification(user.id, {})).rejects.toMatchObject({ status: 429 });
    await expect(service.sendEmailVerification(user.id, {})).rejects.toMatchObject({ status: 429 });
    expect(sms.sendOtpSms).not.toHaveBeenCalled();
    expect(email.sendOtpEmail).not.toHaveBeenCalled();
  });

  it('changes the account only after a right code', async () => {
    otp.verify.mockRejectedValue(new UnauthorizedException('Wrong or expired OTP'));
    await expect(service.verifyMobile(user.id, { otp: '000000' })).rejects.toThrow(UnauthorizedException);
    await expect(service.verifyEmail(user.id, { otp: '000000' })).rejects.toThrow(UnauthorizedException);
    expect(prisma.user.update).not.toHaveBeenCalled();

    otp.verify.mockResolvedValue(undefined);
    await service.verifyMobile(user.id, { otp: '123456' });
    expect(otp.verify).toHaveBeenCalledWith(user.phone, OtpType.SMS, '123456');
    expect(prisma.user.update).toHaveBeenCalledTimes(1);
  });
});
