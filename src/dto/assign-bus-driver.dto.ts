import { ApiProperty } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';

/** The driver to put on a bus (user decisions 2026-12-27). */
export class AssignBusDriverDto {
  @ApiProperty({ description: 'Driver id (a driver of your company)' })
  @IsUUID()
  driverId: string;
}
