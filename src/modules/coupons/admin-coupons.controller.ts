import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { Admin } from '@prisma/client';
import { AdminAuth, CurrentUser } from '../../common';
import { CouponsService } from './coupons.service';
import {
  AdminCouponsQueryDto,
  CreateCouponDto,
  ToggleCouponDto,
  UpdateCouponDto,
} from './dto/coupons.dto';

@AdminAuth()
@Controller('admin/coupons')
export class AdminCouponsController {
  constructor(private readonly couponsService: CouponsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async list(@CurrentUser() admin: Admin, @Query() query: AdminCouponsQueryDto) {
    return this.couponsService.adminListCoupons(admin, query);
  }

  @Get('report')
  @Header('Cache-Control', 'no-store')
  async report(@CurrentUser() admin: Admin) {
    return this.couponsService.adminGetReport(admin);
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  async getOne(@CurrentUser() admin: Admin, @Param('id') id: string) {
    return this.couponsService.adminGetCoupon(admin, id);
  }

  @Post()
  async create(@CurrentUser() admin: Admin, @Body() dto: CreateCouponDto) {
    return this.couponsService.adminCreateCoupon(admin, dto);
  }

  @Patch(':id')
  async update(
    @CurrentUser() admin: Admin,
    @Param('id') id: string,
    @Body() dto: UpdateCouponDto,
  ) {
    return this.couponsService.adminUpdateCoupon(admin, id, dto);
  }

  @Post(':id/duplicate')
  async duplicate(@CurrentUser() admin: Admin, @Param('id') id: string) {
    return this.couponsService.adminDuplicateCoupon(admin, id);
  }

  @Patch(':id/toggle')
  async toggle(
    @CurrentUser() admin: Admin,
    @Param('id') id: string,
    @Body() dto: ToggleCouponDto,
  ) {
    return this.couponsService.adminToggleCoupon(admin, id, dto);
  }

  @Post(':id/archive')
  async archive(@CurrentUser() admin: Admin, @Param('id') id: string) {
    return this.couponsService.adminArchiveCoupon(admin, id);
  }

  @Delete(':id')
  async remove(@CurrentUser() admin: Admin, @Param('id') id: string) {
    return this.couponsService.adminDeleteCoupon(admin, id);
  }
}
