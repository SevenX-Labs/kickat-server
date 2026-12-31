import { Global, Module } from '@nestjs/common';
import { AuditService } from '../../common/services/audit.service';
import { CouponsController } from './coupons.controller';
import { AdminCouponsController } from './admin-coupons.controller';
import { CouponsService } from './coupons.service';

@Global()
@Module({
  controllers: [CouponsController, AdminCouponsController],
  providers: [CouponsService, AuditService],
  exports: [CouponsService],
})
export class CouponsModule {}
