import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
} from 'class-validator';

export enum CouponTypeDto {
  PERCENT = 'PERCENT',
  FIXED = 'FIXED',
}

export enum CouponAudienceDto {
  EVERYONE = 'EVERYONE',
  FIRST_ORDER = 'FIRST_ORDER',
}

export class EvaluateCouponDto {
  @IsOptional()
  @IsString()
  @Length(0, 64)
  code?: string;

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  orderAmount: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  deliveryFee?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  codFee?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  extraFeeAmount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  grandTotalBeforeCoupon?: number;

  @IsOptional()
  @IsBoolean()
  skipAutoApply?: boolean;
}

export class AvailableCouponsQueryDto {
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  orderAmount: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  grandTotalBeforeCoupon?: number;

  @IsOptional()
  @IsString()
  skipAutoApply?: string;
}

export class CreateCouponDto {
  @IsString()
  @Length(3, 40)
  code: string;

  @IsString()
  @Length(2, 120)
  title: string;

  @IsEnum(CouponTypeDto)
  type: CouponTypeDto;

  @Type(() => Number)
  @IsNumber()
  @Min(0.01)
  value: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.01)
  maxDiscountRupees?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  minOrderRupees?: number;

  @IsOptional()
  @IsEnum(CouponAudienceDto)
  audience?: CouponAudienceDto;

  @IsOptional()
  @IsBoolean()
  autoApply?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  perCustomerLimit?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10000000)
  totalUsageLimit?: number | null;

  @IsOptional()
  @IsString()
  startsAt?: string | null;

  @IsOptional()
  @IsString()
  endsAt?: string | null;

  @IsOptional()
  @IsBoolean()
  showInList?: boolean;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateCouponDto {
  @IsOptional()
  @IsString()
  @Length(3, 40)
  code?: string;

  @IsOptional()
  @IsString()
  @Length(2, 120)
  title?: string;

  @IsOptional()
  @IsEnum(CouponTypeDto)
  type?: CouponTypeDto;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.01)
  value?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.01)
  maxDiscountRupees?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  minOrderRupees?: number;

  @IsOptional()
  @IsEnum(CouponAudienceDto)
  audience?: CouponAudienceDto;

  @IsOptional()
  @IsBoolean()
  autoApply?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  perCustomerLimit?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10000000)
  totalUsageLimit?: number | null;

  @IsOptional()
  @IsString()
  startsAt?: string | null;

  @IsOptional()
  @IsString()
  endsAt?: string | null;

  @IsOptional()
  @IsBoolean()
  showInList?: boolean;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class ToggleCouponDto {
  @IsBoolean()
  isActive: boolean;
}

export class AdminCouponsQueryDto {
  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsString()
  status?: string;
}
