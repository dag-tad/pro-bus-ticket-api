import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

const trimEach = ({ value }: { value: unknown }) =>
  Array.isArray(value)
    ? (value as unknown[]).map((v) => (typeof v === 'string' ? v.trim() : v))
    : value;

/** Trims text; blank becomes undefined. */
const trimOrUndefined = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
};

/** F50 (TC05): seats of one trip to unblock. */
export class SeatNumbersDto {
  @ApiProperty({ type: [String], example: ['3', '4'] })
  @Transform(trimEach)
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  seatNumbers: string[];
}

/** F50 (TC05): seats of one trip to block, with an optional reason. */
export class BlockSeatsDto extends SeatNumbersDto {
  @ApiPropertyOptional({
    description: 'Why (for the company only), at most 200 characters',
    example: 'Reserved for the crew',
  })
  @Transform(trimOrUndefined)
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}
