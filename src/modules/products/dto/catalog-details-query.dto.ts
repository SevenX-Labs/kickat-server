import { PickType } from '@nestjs/mapped-types';
import { ProductsQueryDto } from './products-query.dto';

export class CatalogDetailsQueryDto extends PickType(ProductsQueryDto, ['page', 'limit'] as const) {}
