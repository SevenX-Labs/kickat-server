import { Module } from '@nestjs/common';
import { AuditService } from '../../../common/services/audit.service';
import { AdminBannersController } from './admin-banners.controller';
import { AdminBannersService } from './admin-banners.service';

@Module({
  controllers: [AdminBannersController],
  providers: [AdminBannersService, AuditService],
  exports: [AdminBannersService],
})
export class AdminBannersModule {}
