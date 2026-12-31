import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Min,
} from 'class-validator';

export enum BannerKindDto {
  COUPON = 'COUPON',
  IMAGE = 'IMAGE',
}

export enum BannerThemeDto {
  ORANGE = 'ORANGE',
  CREAM = 'CREAM',
  NAVY = 'NAVY',
}

export enum BannerTextAlignDto {
  LEFT = 'LEFT',
  CENTER = 'CENTER',
  RIGHT = 'RIGHT',
}

export enum BannerTextToneDto {
  LIGHT = 'LIGHT',
  DARK = 'DARK',
}

export class CreateBannerDto {
  @IsString()
  @Length(2, 120)
  internalName: string;

  @IsEnum(BannerKindDto)
  bannerKind: BannerKindDto;

  @IsOptional()
  @IsString()
  couponId?: string | null;

  @IsOptional()
  @IsEnum(BannerThemeDto)
  theme?: BannerThemeDto;

  @IsOptional()
  @IsString()
  @Length(0, 100)
  heading?: string | null;

  @IsOptional()
  @IsString()
  @Length(0, 180)
  subtext?: string | null;

  @IsOptional()
  @IsString()
  @Length(0, 40)
  buttonText?: string | null;

  @IsOptional()
  @IsString()
  imageUrl?: string | null;

  @IsOptional()
  @IsString()
  mobileImageUrl?: string | null;

  @IsOptional()
  @IsString()
  @Length(0, 160)
  imageAlt?: string | null;

  @IsOptional()
  @IsEnum(BannerTextAlignDto)
  textAlign?: BannerTextAlignDto;

  @IsOptional()
  @IsEnum(BannerTextToneDto)
  textTone?: BannerTextToneDto;

  @IsOptional()
  @IsBoolean()
  imageOnly?: boolean;

  @IsOptional()
  @IsString()
  @Length(0, 500)
  linkUrl?: string | null;

  @IsString()
  startsAt: string;

  @IsString()
  endsAt: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  order?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateBannerDto {
  @IsOptional()
  @IsString()
  @Length(2, 120)
  internalName?: string;

  @IsOptional()
  @IsEnum(BannerKindDto)
  bannerKind?: BannerKindDto;

  @IsOptional()
  @IsString()
  couponId?: string | null;

  @IsOptional()
  @IsEnum(BannerThemeDto)
  theme?: BannerThemeDto;

  @IsOptional()
  @IsString()
  @Length(0, 100)
  heading?: string | null;

  @IsOptional()
  @IsString()
  @Length(0, 180)
  subtext?: string | null;

  @IsOptional()
  @IsString()
  @Length(0, 40)
  buttonText?: string | null;

  @IsOptional()
  @IsString()
  imageUrl?: string | null;

  @IsOptional()
  @IsString()
  mobileImageUrl?: string | null;

  @IsOptional()
  @IsString()
  @Length(0, 160)
  imageAlt?: string | null;

  @IsOptional()
  @IsEnum(BannerTextAlignDto)
  textAlign?: BannerTextAlignDto;

  @IsOptional()
  @IsEnum(BannerTextToneDto)
  textTone?: BannerTextToneDto;

  @IsOptional()
  @IsBoolean()
  imageOnly?: boolean;

  @IsOptional()
  @IsString()
  @Length(0, 500)
  linkUrl?: string | null;

  @IsOptional()
  @IsString()
  startsAt?: string;

  @IsOptional()
  @IsString()
  endsAt?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  order?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class ToggleBannerDto {
  @IsBoolean()
  isActive: boolean;
}

export class ReorderBannersDto {
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  ids: string[];
}
