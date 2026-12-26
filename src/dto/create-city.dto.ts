import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEnum, IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { REGION } from 'src/enums/region.enum';

export const MAX_CITY_NAME_LENGTH = 100;

export class CreateCityDTO {
  @ApiProperty({
    enum: REGION,
    description: 'Region',
    example: 'Tigray',
    required: true,
  })
  @IsEnum(REGION)
  @IsNotEmpty()
  region: REGION;

  @ApiProperty({
    description: 'City name',
    example: 'Mekelle',
    maxLength: MAX_CITY_NAME_LENGTH,
  })
  // Trimmed first, so "  " is empty and " Adama" is stored as "Adama".
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_CITY_NAME_LENGTH)
  cityName: string;
}
