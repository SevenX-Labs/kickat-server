import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { maskEmail } from '../../common/utils/private-data.util';
import {
  EmailContent,
  renderEmailHtml,
  renderEmailText,
} from '../../common/utils/email-layout.util';

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
  ) {}

  async sendEmail(params: {
    recipient: string;
    subject: string;
    /** Plain text, shown when there is no `content` */
    body: string;
    content?: EmailContent;
    templateCode?: string;
    providerMessageId?: string;
  }) {
    this.logger.log(`[EMAIL DISPATCH] To: ${maskEmail(params.recipient)} | Subject: ${params.subject}`);
    const providerMessageId =
      params.providerMessageId ||
      `msg_email_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    let status = 'SENT';
    let errorMessage: string | undefined = undefined;

    const resendApiKey = this.configService.get<string>('RESEND_API_KEY');
    const fromAddress =
      this.configService.get<string>('RESEND_FROM') ||
      'Kickat <support@kickat.in>';

    const content = params.content ?? {
      heading: params.subject,
      paragraphs: [params.body],
    };

    if (!resendApiKey) {
      this.logger.error('[RESEND ERROR] RESEND_API_KEY is not configured in environment variables.');
      status = 'FAILED';
      errorMessage = 'RESEND_API_KEY is not configured';
    } else {
      try {
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${resendApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: fromAddress,
            to: [params.recipient],
            subject: params.subject,
            text: renderEmailText(content),
            html: renderEmailHtml(content),
          }),
        });

        const resData: any = await response.json();
        if (response.ok && resData?.id) {
          this.logger.log(`[RESEND EMAIL SUCCESS] MessageId: ${resData.id} to ${maskEmail(params.recipient)}`);
        } else {
          this.logger.error(`[RESEND EMAIL ERROR] Failed to send to ${maskEmail(params.recipient)}:`, resData);
          status = 'FAILED';
          errorMessage = resData?.message || JSON.stringify(resData);
        }
      } catch (err: any) {
        this.logger.error(`[RESEND EMAIL ERROR] Exception sending to ${maskEmail(params.recipient)}:`, err);
        status = 'FAILED';
        errorMessage = err instanceof Error ? err.message : 'Send error';
      }
    }

    try {
      await this.prisma.notificationLog.create({
        data: {
          channel: 'EMAIL',
          recipient: params.recipient,
          templateCode: params.templateCode,
          status,
          error: errorMessage,
          providerMessageId,
          retryCount: 0,
        },
      });
      return { success: status === 'SENT', providerMessageId, error: errorMessage };
    } catch (error) {
      this.logger.error('Failed to log email notification:', error);
      return { success: false, error: error instanceof Error ? error.message : 'Send error' };
    }
  }
}
