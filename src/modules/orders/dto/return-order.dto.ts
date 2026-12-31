import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Matches,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export enum ReturnReasonEnum {
  WRONG_ITEM = 'wrong_item',
  DAMAGED = 'damaged',
  EXPIRED = 'expired',
  NOT_AS_DESCRIBED = 'not_as_described',
  OTHER = 'other',
}

export class ReturnItemDto {
  @IsUUID('4', { message: 'orderItemId must be a valid UUID v4' })
  orderItemId: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'quantity must be an integer' })
  @Min(1, { message: 'quantity must be at least 1' })
  quantity?: number;

  @Transform(({ value }) =>
    typeof value === 'string' ? value.toLowerCase() : value,
  )
  @IsEnum(ReturnReasonEnum, {
    message:
      'reason must be one of: wrong_item, damaged, expired, not_as_described, other',
  })
  reason: ReturnReasonEnum;

  @IsOptional()
  @IsString()
  @MaxLength(200, { message: 'reasonOther must not exceed 200 characters' })
  reasonOther?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5, { message: 'photos must not exceed 5 item URLs' })
  @IsUrl({}, { each: true, message: 'Each photo must be a valid URL' })
  photos?: string[];
}

export enum PayoutMethodEnum {
  UPI = 'UPI',
  BANK_TRANSFER = 'BANK_TRANSFER',
}

export class ReturnOrderDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ReturnItemDto)
  items: ReturnItemDto[];

  @IsOptional()
  @IsString()
  @MaxLength(500, {
    message: 'pickupInstructions must not exceed 500 characters',
  })
  pickupInstructions?: string;

  @IsOptional()
  @IsEnum(PayoutMethodEnum, {
    message: 'payoutMethod must be UPI or BANK_TRANSFER',
  })
  payoutMethod?: PayoutMethodEnum;

  @ValidateIf((o) => o.payoutMethod === PayoutMethodEnum.UPI)
  @IsString()
  @MaxLength(100, { message: 'upiId must not exceed 100 characters' })
  upiId?: string;

  @ValidateIf((o) => o.payoutMethod === PayoutMethodEnum.BANK_TRANSFER)
  @IsString()
  @MaxLength(30, { message: 'bankAccountNumber must not exceed 30 characters' })
  bankAccountNumber?: string;

  @ValidateIf((o) => o.payoutMethod === PayoutMethodEnum.BANK_TRANSFER)
  @IsString()
  @Matches(/^[A-Z]{4}0[A-Z0-9]{6}$/, { message: 'bankIfscCode must be a valid IFSC code' })
  bankIfscCode?: string;

  @ValidateIf((o) => o.payoutMethod === PayoutMethodEnum.BANK_TRANSFER)
  @IsString()
  @MaxLength(100, { message: 'bankAccountName must not exceed 100 characters' })
  bankAccountName?: string;
}
