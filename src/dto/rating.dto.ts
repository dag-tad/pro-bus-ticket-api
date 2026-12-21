import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { PaginationDto } from './pagination.dto';

export const RATING_COMMENT_MAX_LENGTH = 500;
export const RATING_RESPONSE_MAX_LENGTH = 500;

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Trims text; blank becomes undefined (no comment). */
const trimOrUndefined = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
};

/** "true" / "false" in a query string. */
const queryBoolean = ({ value }: { value: unknown }) =>
  value === 'true' ? true : value === 'false' ? false : value;

/** F45 (RR01, RR02): the passenger's rating of a completed trip. */
export class SubmitRatingDto {
  @ApiProperty({ description: 'From 1 to 5', minimum: 1, maximum: 5 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  rating: number;

  @ApiPropertyOptional({
    description: `At most ${RATING_COMMENT_MAX_LENGTH} characters`,
    example: 'Clean bus and on time.',
  })
  @Transform(trimOrUndefined)
  @IsOptional()
  @IsString()
  @MaxLength(RATING_COMMENT_MAX_LENGTH)
  comment?: string;
}

/** F45 (TC08): the company's public reply to a review. */
export class RespondToRatingDto {
  @ApiProperty({
    description: `At most ${RATING_RESPONSE_MAX_LENGTH} characters; replaces any earlier reply`,
    example: 'Thank you for travelling with us.',
  })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(RATING_RESPONSE_MAX_LENGTH)
  response: string;
}

/** F45: why the super admin hides a review. */
export class HideRatingDto {
  @ApiProperty({ description: 'At most 200 characters', example: 'Abusive' })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  reason: string;
}

/** Reviews for the company admin or the super admin. */
export class RatingListQueryDto extends PaginationDto {
  @ApiPropertyOptional({
    description: 'Only hidden (true) or only shown (false) reviews',
  })
  @Transform(queryBoolean)
  @IsOptional()
  @IsBoolean()
  hidden?: boolean;

  @ApiPropertyOptional({ description: 'Only this rating (1 to 5)' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  rating?: number;
}
