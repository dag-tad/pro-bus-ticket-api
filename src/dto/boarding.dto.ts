import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';

/**
 * A boarding credential (audit F30): the token a QR code carries, or the
 * six-digit ticket number a passenger reads out. Exactly one of the two.
 */
export class BoardingCredentialDto {
  @ApiProperty({
    description: 'The token read from the QR code (64 hex characters)',
    required: false,
  })
  @ValidateIf((o: BoardingCredentialDto) => o.ticketNumber === undefined)
  @IsString()
  @Matches(/^[0-9a-fA-F]{64}$/, {
    message: 'qrToken must be the 64-character token of the QR code',
  })
  qrToken?: string;

  @ApiProperty({
    description: 'The six-digit ticket number',
    required: false,
    example: '042817',
  })
  @ValidateIf((o: BoardingCredentialDto) => o.qrToken === undefined)
  @IsString()
  @Matches(/^\d{6}$/, { message: 'ticketNumber must be six digits' })
  ticketNumber?: string;
}

/** The conductor of a trip; null removes the assignment (audit F30). */
export class AssignConductorDto {
  @ApiProperty({
    description:
      'A CONDUCTOR or CHECKER user of the company, or null to remove the assignment',
    nullable: true,
  })
  @ValidateIf((o: AssignConductorDto) => o.conductorId !== null)
  @IsUUID()
  conductorId: string | null;
}

export class BoardingPageQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 100;
}

/**
 * The driver app's schedule (decisions 2026-12-31): Ethiopian calendar days
 * `from`..`to` (YYYY-MM-DD, inclusive), at most 31 days.
 */
export class BoardingScheduleQueryDto {
  @ApiProperty({ example: '2026-12-28' })
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be YYYY-MM-DD' })
  from!: string;

  @ApiProperty({ example: '2027-01-03' })
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be YYYY-MM-DD' })
  to!: string;
}
