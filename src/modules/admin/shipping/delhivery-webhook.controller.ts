import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
} from '@nestjs/common';
import { DelhiveryWebhookService } from './delhivery-webhook.service';

@Controller('shipping/webhook/delhivery')
export class DelhiveryWebhookController {
  constructor(private readonly webhookService: DelhiveryWebhookService) {}

  // Typed as `any` so the global whitelist pipe leaves the payload untouched.
  @Post()
  @HttpCode(HttpStatus.OK)
  handleWebhook(@Headers() headers: Record<string, any>, @Body() body: any) {
    return this.webhookService.processWebhook({ headers, body });
  }

  @Get()
  handleProbe() {
    return { success: true, status: 'active' };
  }
}
