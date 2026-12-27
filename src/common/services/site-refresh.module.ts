import { Global, Module } from '@nestjs/common';
import { SiteRefreshService } from './site-refresh.service';

@Global()
@Module({
  providers: [SiteRefreshService],
  exports: [SiteRefreshService],
})
export class SiteRefreshModule {}
