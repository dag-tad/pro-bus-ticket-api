import { ApiProperty, PartialType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';
import { BusClass } from 'src/enums/bus-class.enum';
import { FuelType } from 'src/enums/fuel-type.enum';

const CELL_TYPES = ['driver', 'seat', 'aisle', 'door', 'restroom'] as const;

/** F53: a cell of a bus model layout; seat numbers are text, as the web app sends them. */
class BusModelSeatCellDTO {
  @ApiProperty({ enum: CELL_TYPES, example: 'seat' })
  @IsIn(CELL_TYPES)
  type!: (typeof CELL_TYPES)[number];

  @ApiProperty({
    type: 'string',
    nullable: true,
    required: false,
    example: '12',
    description: 'Text; a number is accepted and stored as text',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'number' ? String(value) : value,
  )
  @IsString()
  @IsOptional()
  seatNumber?: string | null;
}

export class BusAmenitiesDTO {
  @ApiProperty({ description: 'TV availability', example: true })
  @IsBoolean()
  tv: boolean;

  @ApiProperty({ description: 'WiFi availability', example: false })
  @IsBoolean()
  wifi: boolean;

  @ApiProperty({ description: 'Restroom availability', example: true })
  @IsBoolean()
  restroom: boolean;

  @ApiProperty({ description: 'Power outlet availability', example: true })
  @IsBoolean()
  usbCharging: boolean;

  @ApiProperty({ description: 'Air conditioning availability', example: true })
  @IsBoolean()
  ac: boolean;

  @ApiProperty({ description: 'Reclining seats availability', example: true })
  @IsBoolean()
  recliningSeats: boolean;

  @ApiProperty({ description: 'Reading light availability', example: true })
  @IsBoolean()
  readingLight: boolean;
}

/** F53: validated against what the web app's bus model form sends. */
export class CreateBusModelDTO {
  @ApiProperty({ description: 'Bus manufacturer name', example: 'Toyota' })
  @IsString()
  @IsNotEmpty()
  manufacturer: string;

  @ApiProperty({ description: 'Bus model', example: 'Coaster' })
  @IsString()
  @IsNotEmpty()
  model: string;

  @ApiProperty({ description: 'Year of manufacture', example: 2026 })
  @IsInt()
  yearOfManufacture: number;

  @ApiProperty({ description: 'Total seats', example: 40 })
  @IsInt()
  @Min(1)
  totalSeats: number;

  @ApiProperty({ description: 'Bus amenities', type: BusAmenitiesDTO })
  @IsObject()
  @ValidateNested()
  @Type(() => BusAmenitiesDTO)
  amenities!: BusAmenitiesDTO;

  @ApiProperty({
    description: 'Bus class',
    enum: BusClass,
    example: 'standard',
    required: false,
  })
  @IsIn(Object.values(BusClass))
  @IsOptional()
  class?: BusClass;

  @ApiProperty({
    description: 'Fuel type',
    enum: FuelType,
    example: 'diesel',
    required: false,
  })
  @IsIn(Object.values(FuelType))
  @IsOptional()
  fuelType?: FuelType;

  @ApiProperty({ description: 'Description', required: false })
  @IsString()
  @IsOptional()
  description?: string;

  @ApiProperty({
    description: '2D seat layout: rows of cells',
    type: 'array',
    items: { type: 'array', items: { type: 'object' } },
    example: [
      [
        { type: 'seat', seatNumber: '1' },
        { type: 'seat', seatNumber: '2' },
        { type: 'door', seatNumber: null },
      ],
      [
        { type: 'seat', seatNumber: '3' },
        { type: 'aisle', seatNumber: null },
        { type: 'seat', seatNumber: '4' },
      ],
    ],
  })
  @IsArray()
  @IsArray({ each: true })
  @ValidateNested({ each: true })
  @Type(() => BusModelSeatCellDTO)
  seatLayout!: BusModelSeatCellDTO[][];
}

/** F53: an edit may send only some fields. */
export class UpdateBusModelDTO extends PartialType(CreateBusModelDTO) {}
