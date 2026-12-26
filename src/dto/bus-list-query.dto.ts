import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID } from 'class-validator';
import { BusClass } from 'src/enums/bus-class.enum';
import { BusStatus } from 'src/enums/bus-status.enum';
import { PaginationDto } from './pagination.dto';

/**
 * `GET /bus/paginate`: the list query, plus the buses page's filters. The
 * search matches the bus and plate numbers and the model's name and maker.
 */
export class BusListQueryDto extends PaginationDto {
  @ApiPropertyOptional({ description: 'Only buses of this bus model' })
  @IsOptional()
  @IsUUID()
  busModelId?: string;

  @ApiPropertyOptional({
    description: 'Only buses whose model has this class',
    enum: BusClass,
  })
  @IsOptional()
  @IsIn(Object.values(BusClass))
  class?: BusClass;

  @ApiPropertyOptional({
    description: 'Only buses in this status',
    enum: BusStatus,
  })
  @IsOptional()
  @IsIn(Object.values(BusStatus))
  status?: BusStatus;
}
