import {
  IsBoolean,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { Type } from 'class-transformer';

export class KickCoinsQuoteDto {
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  orderAmount: number;

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  grandTotalBeforeCoins: number;

  @IsOptional()
  @IsBoolean()
  hasActiveCoupon?: boolean;
}

export class KickCoinsHistoryQueryDto {
  @IsOptional()
  @IsString()
  filter?: 'all' | 'earned' | 'used' | 'expired';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit?: number;
}

export class AdminAdjustKickCoinsDto {
  @Type(() => Number)
  @IsInt()
  coinsDelta: number;

  @IsString()
  @MinLength(3, { message: 'Please provide a clear reason (at least 3 characters).' })
  @MaxLength(300)
  reason: string;
}

