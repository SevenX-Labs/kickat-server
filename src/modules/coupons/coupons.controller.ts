import {
  Body,
  Controller,
  Get,
  Header,
  Post,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Auth, CurrentUser } from '../../common';
import { CouponsService } from './coupons.service';
import { AvailableCouponsQueryDto, EvaluateCouponDto } from './dto/coupons.dto';
import { rupeesToPaise } from './coupons-rules.util';

@Controller('coupons')
export class CouponsController {
  constructor(private readonly couponsService: CouponsService) {}

  /**
   * Non-personal offer hints for guests and product/banner copy.
   * Never contains personal eligibility or account state.
   */
  @Get('public-hints')
  @Throttle({ 'coupon-list': { limit: 60, ttl: 60000 } })
  async getPublicHints() {
    return this.couponsService.getPublicHints();
  }

  /**
   * Authenticated check used to hide FIRST_ORDER banners from returning customers
   * on the client without putting personal data into the cached homepage.
   */
  @Get('first-order-eligible')
  @Auth()
  @Header('Cache-Control', 'no-store')
  @Throttle({ 'coupon-list': { limit: 60, ttl: 60000 } })
  async getFirstOrderEligible(@CurrentUser('id') userId: string) {
    return this.couponsService.getFirstOrderEligibility(userId);
  }

  /**
   * Authenticated list of available & unavailable coupons with reasons.
   */
  @Get('available')
  @Auth()
  @Header('Cache-Control', 'no-store')
  @Throttle({ 'coupon-list': { limit: 60, ttl: 60000 } })
  async getAvailable(
    @CurrentUser('id') userId: string,
    @Query() query: AvailableCouponsQueryDto,
  ) {
    return this.couponsService.getAvailableCoupons(userId, {
      orderAmountPaise: rupeesToPaise(Number(query.orderAmount || 0)),
      grandTotalBeforeCouponPaise:
        query.grandTotalBeforeCoupon !== undefined
          ? rupeesToPaise(Number(query.grandTotalBeforeCoupon))
          : undefined,
      skipAutoApply: query.skipAutoApply === 'true' || query.skipAutoApply === '1',
    });
  }

  /**
   * Evaluates a typed code or chooses the best eligible auto-apply coupon.
   * Rate-limited tightly to prevent brute-forcing coupon codes.
   */
  @Post('evaluate')
  @Auth()
  @Header('Cache-Control', 'no-store')
  @Throttle({ 'coupon-apply': { limit: 15, ttl: 60000 } })
  async evaluate(
    @CurrentUser('id') userId: string,
    @Body() dto: EvaluateCouponDto,
  ) {
    return this.couponsService.evaluateForCustomer(userId, {
      code: dto.code,
      orderAmountPaise: rupeesToPaise(Number(dto.orderAmount || 0)),
      grandTotalBeforeCouponPaise:
        dto.grandTotalBeforeCoupon !== undefined
          ? rupeesToPaise(Number(dto.grandTotalBeforeCoupon))
          : undefined,
      skipAutoApply: Boolean(dto.skipAutoApply),
    });
  }
}
