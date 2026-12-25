import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';
import { BusClass } from 'src/enums/bus-class.enum';
import { FuelType } from 'src/enums/fuel-type.enum';
import { PaginationDto } from './pagination.dto';

/** `GET /bus/model/paginate`: the list query, plus the bus models page's class and fuel filters. */
export class BusModelListQueryDto extends PaginationDto {
  @ApiPropertyOptional({
    description: 'Only models of this class',
    enum: BusClass,
  })
  @IsOptional()
  @IsIn(Object.values(BusClass))
  class?: BusClass;

  @ApiPropertyOptional({
    description: 'Only models with this fuel type',
    enum: FuelType,
  })
  @IsOptional()
  @IsIn(Object.values(FuelType))
  fuelType?: FuelType;
}
