import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsUUID,
  IsNotEmpty,
  IsString,
  IsOptional,
  IsArray,
  ValidateNested,
  MaxLength,
  IsBoolean,
  IsIn,
} from 'class-validator';
import { SeatCellDTO } from './seat-cell.dto';
import { BusStatus } from 'src/enums/bus-status.enum';

const trimmed = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class UpdateBusDTO {
  @ApiProperty({
    description: 'Model ID',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @IsUUID()
  @IsNotEmpty()
  busModelId!: string;

  @ApiProperty({
    description: 'Plate number',
    example: '3-ET-A12345',
  })
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  plateNumber: string;

  @ApiProperty({
    description: 'Bus number',
    example: '4422',
  })
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  busNumber: string;

  @ApiProperty({
    description: 'Company ID',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @IsUUID()
  @IsOptional()
  companyId?: string;

  @ApiProperty({
    description: '2D Seat layout array',
    type: 'array',
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ['driver', 'seat', 'aisle', 'door', 'restroom'],
          },
          seatNumber: { type: 'number', nullable: true },
        },
      },
    },
    example: [
      [
        { type: 'seat', seatNumber: 1 },
        { type: 'seat', seatNumber: 2 },
        { type: 'door', seatNumber: null },
      ],
      [
        { type: 'seat', seatNumber: 3 },
        { type: 'seat', seatNumber: 4 },
        { type: 'aisle', seatNumber: null },
        { type: 'seat', seatNumber: 5 },
      ],
    ],
  })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SeatCellDTO)
  seatLayout!: SeatCellDTO[][];

  @ApiProperty({
    description:
      "Also give this layout and model to the company's other buses of the bus's current model",
    example: false,
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  applyForAll?: boolean;

  @ApiPropertyOptional({
    description:
      'New status (decisions 2026-12-26), recorded in the status history; left out keeps it',
    enum: BusStatus,
  })
  @IsOptional()
  @IsIn(Object.values(BusStatus))
  status?: BusStatus;
}
