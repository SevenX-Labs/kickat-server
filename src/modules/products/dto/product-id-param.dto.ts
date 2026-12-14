import { IsNotEmpty, IsString, Matches } from 'class-validator';

export class ProductIdParamDto {
  @IsString()
  @IsNotEmpty()
  @Matches(/^[a-zA-Z0-9._-]+$/, {
    message: 'id must be a valid UUID v4 or product slug',
  })
  id: string;
}
