import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsUUID,
  IsNotEmpty,
  IsString,
  IsOptional,
  IsIn,
  MaxLength,
} from 'class-validator';
import { BusStatus } from 'src/enums/bus-status.enum';

const trimmed = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/**
 * `POST /bus/duplicate` (decisions 2026-12-26): a new bus with the source's
 * model and numbered seat layout, and its own bus number, plate and status.
 */
export class DuplicateBusDTO {
  @ApiProperty({
    description: 'Source bus ID',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @IsUUID()
  @IsNotEmpty()
  busId?: string;

  @ApiProperty({
    description: 'Plate number (unique across all companies)',
    example: '3-ET-A12345',
  })
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  plateNumber: string;

  @ApiProperty({
    description: 'Bus number (unique within the company)',
    example: '4422',
  })
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  busNumber: string;

  @ApiPropertyOptional({
    description: 'Status of the new bus; active when left out',
    enum: BusStatus,
  })
  @IsOptional()
  @IsIn(Object.values(BusStatus))
  status?: BusStatus;

  @ApiPropertyOptional({
    description:
      "Company ID. Ignored for company staff (their own company); a super admin may leave it out to use the source's company.",
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @IsUUID()
  @IsOptional()
  companyId?: string;
}
