import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';

/** Trims text; blank becomes null (cleared). */
const trimOrNull = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
};

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/**
 * PATCH /profile: a passenger edits their own details (decisions 2026-12-31).
 * Fields left out stay as they are; null or "" clears email, national ID or
 * city. The phone is the sign-in ID and is not editable here.
 */
export class UpdateProfileDto {
  @ApiPropertyOptional({ example: 'Hanna' })
  @Transform(trim)
  @ValidateIf((o: UpdateProfileDto) => o.firstName !== undefined)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  firstName?: string;

  @ApiPropertyOptional({ example: 'Tadesse' })
  @Transform(trim)
  @ValidateIf((o: UpdateProfileDto) => o.lastName !== undefined)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  lastName?: string;

  @ApiPropertyOptional({ example: 'hanna@example.com', nullable: true })
  @Transform(trimOrNull)
  @IsOptional()
  @IsEmail({}, { message: 'Enter a valid email address.' })
  @MaxLength(254)
  email?: string | null;

  @ApiPropertyOptional({
    description: 'National ID / Fayda number',
    example: 'ETH-FYD-44109283',
    nullable: true,
  })
  @Transform(trimOrNull)
  @IsOptional()
  @IsString()
  @MaxLength(50)
  nationalId?: string | null;

  @ApiPropertyOptional({ example: 'Addis Ababa', nullable: true })
  @Transform(trimOrNull)
  @IsOptional()
  @IsString()
  @MaxLength(100)
  city?: string | null;
}
