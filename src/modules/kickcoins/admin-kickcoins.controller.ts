import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import { Admin } from '@prisma/client';
import { AdminAuth, CurrentUser } from '../../common';
import { KickCoinsService } from './kickcoins.service';
import { AdminAdjustKickCoinsDto } from './dto/kickcoins.dto';
import { KickCoinsSettings } from './kickcoins-rules.util';

@AdminAuth()
@Controller('admin/kickcoins')
export class AdminKickCoinsController {
  constructor(private readonly kickCoinsService: KickCoinsService) {}

  @Get('settings')
  @Header('Cache-Control', 'no-store')
  async getSettings() {
    const [settings, returnWindowDays] = await Promise.all([
      this.kickCoinsService.getSettings(),
      this.kickCoinsService.getReturnWindowDays(),
    ]);
    return { success: true, data: { ...settings, returnWindowDays } };
  }

  @Patch('settings')
  async updateSettings(@Body() body: Partial<KickCoinsSettings>) {
    const updated = await this.kickCoinsService.updateSettings(body);
    return {
      success: true,
      message: 'KickCoins settings saved.',
      data: updated,
    };
  }

  @Get('customers/:id')
  @Header('Cache-Control', 'no-store')
  async getCustomerKickCoins(@Param('id') userId: string) {
    const data = await this.kickCoinsService.adminGetCustomerKickCoins(userId);
    return { success: true, data };
  }

  @Post('customers/:id/adjust')
  async adjustCustomerKickCoins(
    @Param('id') userId: string,
    @CurrentUser() admin: Admin,
    @Body() dto: AdminAdjustKickCoinsDto,
  ) {
    const balances = await this.kickCoinsService.adminAdjustCoins(
      userId,
      admin?.id || 'ADMIN',
      dto.coinsDelta,
      dto.reason,
    );
    return {
      success: true,
      message:
        dto.coinsDelta > 0
          ? `Added ${dto.coinsDelta} KickCoins to customer wallet.`
          : `Removed ${Math.abs(dto.coinsDelta)} KickCoins from customer wallet.`,
      data: balances,
    };
  }

  @Get('report')
  @Header('Cache-Control', 'no-store')
  async getReport() {
    const data = await this.kickCoinsService.getAdminReport();
    return { success: true, data };
  }
}

