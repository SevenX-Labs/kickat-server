import {
  IsBoolean,
  IsEmail,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from "class-validator";
import { Type, Transform } from "class-transformer";

export class SocialLinksDto {
  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" && value.trim() !== "" ? value.trim() : undefined))
  @ValidateIf((_, value) => typeof value === "string" && value.trim() !== "")
  @IsUrl({}, { message: "instagram must be a valid URL" })
  instagram?: string;

  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" && value.trim() !== "" ? value.trim() : undefined))
  @ValidateIf((_, value) => typeof value === "string" && value.trim() !== "")
  @IsUrl({}, { message: "facebook must be a valid URL" })
  facebook?: string;

  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" && value.trim() !== "" ? value.trim() : undefined))
  @ValidateIf((_, value) => typeof value === "string" && value.trim() !== "")
  @IsUrl({}, { message: "youtube must be a valid URL" })
  youtube?: string;

  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" && value.trim() !== "" ? value.trim() : undefined))
  @ValidateIf((_, value) => typeof value === "string" && value.trim() !== "")
  @IsUrl({}, { message: "twitter must be a valid URL" })
  twitter?: string;

  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" && value.trim() !== "" ? value.trim() : undefined))
  @ValidateIf((_, value) => typeof value === "string" && value.trim() !== "")
  @IsUrl({}, { message: "linkedin must be a valid URL" })
  linkedin?: string;
}

export class UpdateGeneralSettingsDto {
  @IsOptional()
  @IsString({ message: "storeName must be a string" })
  storeName?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => SocialLinksDto)
  socialLinks?: SocialLinksDto;

  @IsOptional()
  @IsEmail({}, { message: "supportEmail must be a valid email address" })
  supportEmail?: string;

  @IsOptional()
  @IsString({ message: "supportPhone must be a string" })
  supportPhone?: string;

  @IsOptional()
  @IsBoolean({ message: "maintenanceMode must be a boolean" })
  maintenanceMode?: boolean;
}

export class RazorpayConfigDto {
  @IsOptional()
  @IsBoolean({ message: "enabled must be a boolean" })
  enabled?: boolean;

  @IsOptional()
  @IsString({ message: "keyId must be a string" })
  keyId?: string;

  @IsOptional()
  @IsString({ message: "keySecret must be a string" })
  keySecret?: string;

  @IsOptional()
  @IsString({ message: "webhookSecret must be a string" })
  webhookSecret?: string;
}

export class CodConfigDto {
  @IsOptional()
  @IsBoolean({ message: "enabled must be a boolean" })
  enabled?: boolean;

  @IsOptional()
  @IsNumber({}, { message: "minOrderAmount must be a number" })
  @Min(0, { message: "minOrderAmount cannot be negative" })
  minOrderAmount?: number;

  @IsOptional()
  @IsNumber({}, { message: "maxOrderAmount must be a number" })
  @Min(0, { message: "maxOrderAmount cannot be negative" })
  maxOrderAmount?: number;

  @IsOptional()
  @IsBoolean({ message: "extraFeeEnabled must be a boolean" })
  extraFeeEnabled?: boolean;

  @IsOptional()
  @IsNumber({}, { message: "extraFee must be a number" })
  @Min(0, { message: "extraFee cannot be negative" })
  extraFee?: number;
}

export class SimpleGatewayConfigDto {
  @IsOptional()
  @IsBoolean({ message: "enabled must be a boolean" })
  enabled?: boolean;
}

export class UpdatePaymentSettingsDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => RazorpayConfigDto)
  razorpay?: RazorpayConfigDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => CodConfigDto)
  cod?: CodConfigDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => SimpleGatewayConfigDto)
  upi?: SimpleGatewayConfigDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => SimpleGatewayConfigDto)
  card?: SimpleGatewayConfigDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => SimpleGatewayConfigDto)
  wallet?: SimpleGatewayConfigDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => SimpleGatewayConfigDto)
  netbanking?: SimpleGatewayConfigDto;
}

export class UpdateTaxSettingsDto {
  @IsOptional()
  @IsBoolean({ message: "gstEnabled must be a boolean" })
  gstEnabled?: boolean;

  @IsOptional()
  @IsString({ message: "gstNumber must be a string" })
  gstNumber?: string;

  @IsOptional()
  @IsNumber({}, { message: "gstPercentage must be a number" })
  @Min(0, { message: "gstPercentage cannot be negative" })
  @Max(100, { message: "gstPercentage cannot exceed 100" })
  gstPercentage?: number;

  @IsOptional()
  @IsBoolean({ message: "gstAppliesToDelivery must be a boolean" })
  gstAppliesToDelivery?: boolean;

  @IsOptional()
  @IsBoolean({ message: "taxInclusive must be a boolean" })
  taxInclusive?: boolean;
}

export class UpdateDeliverySettingsDto {
  @IsOptional()
  @IsBoolean({ message: "deliveryFeeEnabled must be a boolean" })
  deliveryFeeEnabled?: boolean;

  @IsOptional()
  @IsNumber({}, { message: "deliveryFee must be a number" })
  @Min(0, { message: "deliveryFee cannot be negative" })
  deliveryFee?: number;

  @IsOptional()
  @IsNumber({}, { message: "freeDeliveryThreshold must be a number" })
  @Min(0, { message: "freeDeliveryThreshold cannot be negative" })
  freeDeliveryThreshold?: number;

  @IsOptional()
  @IsNumber({}, { message: "estimatedDays must be a number" })
  @Min(0, { message: "estimatedDays cannot be negative" })
  estimatedDays?: number;

  @IsOptional()
  @IsString({ message: "courierDefault must be a string" })
  courierDefault?: string;

  @IsOptional()
  @IsBoolean({ message: "extraFeeEnabled must be a boolean" })
  extraFeeEnabled?: boolean;

  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString({ message: "extraFeeName must be a string" })
  extraFeeName?: string;

  @IsOptional()
  @IsNumber({}, { message: "extraFeeAmount must be a number" })
  @Min(0, { message: "extraFeeAmount cannot be negative" })
  extraFeeAmount?: number;

  @IsOptional()
  @IsBoolean({ message: "isExtraFeeCompulsory must be a boolean" })
  isExtraFeeCompulsory?: boolean;

  @IsOptional()
  @IsNumber({}, { message: "returnWindowDays must be a number" })
  @Min(0, { message: "returnWindowDays cannot be negative" })
  @Max(90, { message: "returnWindowDays cannot exceed 90 days" })
  returnWindowDays?: number;

  @IsOptional()
  @IsBoolean({ message: "autoPickupEnabled must be a boolean" })
  autoPickupEnabled?: boolean;

  @IsOptional()
  @Matches(/^(1[0-8]):[0-5]\d$/, {
    message: "autoPickupTime must be between 10:00 and 18:59 (HH:mm)",
  })
  autoPickupTime?: string;

  @IsOptional()
  @IsBoolean({ message: "autoPickupSkipSunday must be a boolean" })
  autoPickupSkipSunday?: boolean;
}


export class UpdateManufacturingSettingsDto {
  @IsOptional()
  @IsString({ message: "manufacturerName must be a string" })
  manufacturerName?: string;

  @IsOptional()
  @IsString({ message: "manufacturerAddress must be a string" })
  manufacturerAddress?: string;

  @IsOptional()
  @IsString({ message: "marketedBy must be a string" })
  marketedBy?: string;

  @IsOptional()
  @IsString({ message: "countryOfOrigin must be a string" })
  countryOfOrigin?: string;

  @IsOptional()
  @IsString({ message: "consumerCareEmail must be a string" })
  consumerCareEmail?: string;

  @IsOptional()
  @IsString({ message: "consumerCarePhone must be a string" })
  consumerCarePhone?: string;

  @IsOptional()
  @IsString({ message: "qualityStandard must be a string" })
  qualityStandard?: string;

  @IsOptional()
  @IsString({ message: "cinNumber must be a string" })
  cinNumber?: string;

  @IsOptional()
  @IsString({ message: "shelfLife must be a string" })
  shelfLife?: string;
}

export class UpdateAllSettingsDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateGeneralSettingsDto)
  general?: UpdateGeneralSettingsDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => UpdatePaymentSettingsDto)
  payment?: UpdatePaymentSettingsDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateTaxSettingsDto)
  tax?: UpdateTaxSettingsDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateDeliverySettingsDto)
  delivery?: UpdateDeliverySettingsDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateManufacturingSettingsDto)
  manufacturing?: UpdateManufacturingSettingsDto;
}
