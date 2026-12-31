import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import { Admin } from '@prisma/client';
import { AdminAuth, CurrentUser } from '../../../common';
import { AdminBannersService } from './admin-banners.service';
import {
  CreateBannerDto,
  ReorderBannersDto,
  ToggleBannerDto,
  UpdateBannerDto,
} from './dto/banners.dto';

@AdminAuth()
@Controller('admin/banners')
export class AdminBannersController {
  constructor(private readonly bannersService: AdminBannersService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async list(@CurrentUser() admin: Admin) {
    return this.bannersService.list(admin);
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  async getOne(@CurrentUser() admin: Admin, @Param('id') id: string) {
    return this.bannersService.getOne(admin, id);
  }

  @Post()
  async create(@CurrentUser() admin: Admin, @Body() dto: CreateBannerDto) {
    return this.bannersService.create(admin, dto);
  }

  @Patch('reorder')
  async reorder(@CurrentUser() admin: Admin, @Body() dto: ReorderBannersDto) {
    return this.bannersService.reorder(admin, dto);
  }

  @Patch(':id')
  async update(
    @CurrentUser() admin: Admin,
    @Param('id') id: string,
    @Body() dto: UpdateBannerDto,
  ) {
    return this.bannersService.update(admin, id, dto);
  }

  @Post(':id/duplicate')
  async duplicate(@CurrentUser() admin: Admin, @Param('id') id: string) {
    return this.bannersService.duplicate(admin, id);
  }

  @Patch(':id/toggle')
  async toggle(
    @CurrentUser() admin: Admin,
    @Param('id') id: string,
    @Body() dto: ToggleBannerDto,
  ) {
    return this.bannersService.toggle(admin, id, dto);
  }

  @Delete(':id')
  async remove(@CurrentUser() admin: Admin, @Param('id') id: string) {
    return this.bannersService.remove(admin, id);
  }
}
