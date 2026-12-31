import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Auth, CurrentUser } from '../../common';
import { KickCoinsService } from './kickcoins.service';
import {
  KickCoinsHistoryQueryDto,
  KickCoinsQuoteDto,
} from './dto/kickcoins.dto';
import { rupeesToPaise } from './kickcoins-rules.util';

@Controller('kickcoins')
export class KickCoinsController {
  constructor(private readonly kickCoinsService: KickCoinsService) {}

  /** Public, non-personal rules config for Terms / FAQ pages. */
  @Get('config')
  @Header('Cache-Control', 'public, max-age=60')
  async getConfig() {
    const config = await this.kickCoinsService.getPublicConfig();
    return { success: true, config };
  }

  /** Personal summary — never cached. */
  @Auth()
  @Get('summary')
  @Header('Cache-Control', 'no-store')
  async getSummary(@CurrentUser('id') userId: string) {
    const summary = await this.kickCoinsService.getSummary(userId);
    return { success: true, ...summary };
  }

  @Auth()
  @Get('cards')
  @Header('Cache-Control', 'no-store')
  async getCards(@CurrentUser('id') userId: string) {
    const cards = await this.kickCoinsService.getCards(userId);
    return { success: true, cards };
  }

  @Auth()
  @Get('cards/:id')
  @Header('Cache-Control', 'no-store')
  async getCard(@CurrentUser('id') userId: string, @Param('id') id: string) {
    const card = await this.kickCoinsService.getCardForUser(userId, id);
    return { success: true, card };
  }

  /** Owner-only, rate-limited, safe if called twice. */
  @Auth()
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('cards/:id/scratch')
  @Header('Cache-Control', 'no-store')
  async scratchCard(@CurrentUser('id') userId: string, @Param('id') id: string) {
    return this.kickCoinsService.scratchCard(userId, id);
  }

  @Auth()
  @Get('history')
  @Header('Cache-Control', 'no-store')
  async getHistory(
    @CurrentUser('id') userId: string,
    @Query() query: KickCoinsHistoryQueryDto,
  ) {
    const data = await this.kickCoinsService.getHistory(userId, query);
    return { success: true, ...data };
  }

  @Auth()
  @Post('quote')
  @Header('Cache-Control', 'no-store')
  async getQuote(
    @CurrentUser('id') userId: string,
    @Body() dto: KickCoinsQuoteDto,
  ) {
    const quote = await this.kickCoinsService.getCheckoutQuote(userId, {
      orderAmountPaise: rupeesToPaise(dto.orderAmount),
      grandTotalBeforeCoinsPaise: rupeesToPaise(dto.grandTotalBeforeCoins),
      hasActiveCoupon: dto.hasActiveCoupon,
    });
    return { success: true, ...quote };
  }
}

