import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { KickCoinsService } from './kickcoins.service';

@Injectable()
export class KickCoinsCronService {
  private readonly logger = new Logger(KickCoinsCronService.name);

  constructor(private readonly kickCoinsService: KickCoinsService) {}

  @Cron(CronExpression.EVERY_10_MINUTES)
  async handleSafetySweep() {
    try {
      const res = await this.kickCoinsService.runSafetySweep();
      if (res.processedUsers > 0) {
        this.logger.log(`KickCoins sweep settled ${res.processedUsers} wallet(s).`);
      }
      return res;
    } catch (err: any) {
      this.logger.error('Error during KickCoins safety sweep', err?.stack || err);
      return { processedUsers: 0 };
    }
  }
}

