import { Global, Module } from '@nestjs/common';
import { KickCoinsController } from './kickcoins.controller';
import { AdminKickCoinsController } from './admin-kickcoins.controller';
import { KickCoinsService } from './kickcoins.service';
import { KickCoinsCronService } from './kickcoins-cron.service';

@Global()
@Module({
  controllers: [KickCoinsController, AdminKickCoinsController],
  providers: [KickCoinsService, KickCoinsCronService],
  exports: [KickCoinsService],
})
export class KickCoinsModule {}
