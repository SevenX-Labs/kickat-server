import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { maskEmail } from '../utils/private-data.util';
import {
  EmailContent,
  renderEmailHtml,
  renderEmailText,
} from '../utils/email-layout.util';

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);

  constructor(private readonly configService: ConfigService) {}

  /**
   * Send 6-digit Verification OTP via Resend Email API
   */
  async sendOtpEmail(toEmail: string, otp: string): Promise<boolean> {
    const resendApiKey = this.configService.get<string>('RESEND_API_KEY');
    const from =
      this.configService.get<string>('RESEND_FROM') ||
      'Kickat <support@kickat.in>';

    const subject = 'Your Kickat Verification Code';
    const content: EmailContent = {
      preheader: 'Your code is valid for 10 minutes.',
      heading: 'Your verification code',
      greeting: 'Hello,',
      paragraphs: [
        'Use this code to verify your email address on KickAt. It is valid for 10 minutes.',
      ],
      code: otp,
      note: 'Never share this code with anyone. KickAt staff will never ask for it. If you did not request it, you can ignore this email.',
    };

    if (!resendApiKey) {
      this.logger.error('[RESEND OTP ERROR] RESEND_API_KEY is missing in environment variables.');
      return false;
    }

    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from,
          to: [toEmail],
          subject,
          text: renderEmailText(content),
          html: renderEmailHtml(content),
        }),
        signal: AbortSignal.timeout(5000),
      });

      const resData: any = await response.json();
      if (response.ok && resData?.id) {
        this.logger.log(`[RESEND OTP SUCCESS] MessageId: ${resData.id} to ${maskEmail(toEmail)}`);
        return true;
      } else {
        this.logger.error(`[RESEND OTP ERROR] Failed to send OTP to ${maskEmail(toEmail)}:`, resData);
        return false;
      }
    } catch (error: any) {
      this.logger.error(`[RESEND OTP EXCEPTION] Failed sending to ${maskEmail(toEmail)}:`, error);
      return false;
    }
  }
}
