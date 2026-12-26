import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { REGION } from 'src/enums/region.enum';
import { MAX_CITY_NAME_LENGTH } from './create-city.dto';

/** The Edit City page: either field may be sent; the rules match creating one. */
export class UpdateCityDTO {
  @ApiPropertyOptional({ enum: REGION, example: 'Amhara' })
  @IsOptional()
  @IsEnum(REGION)
  region?: REGION;

  @ApiPropertyOptional({
    example: 'Bahir Dar',
    maxLength: MAX_CITY_NAME_LENGTH,
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_CITY_NAME_LENGTH)
  cityName?: string;
}
