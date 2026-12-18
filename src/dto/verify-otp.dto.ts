import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, Matches } from 'class-validator';

export class VerifyOtpDTO {
  @ApiProperty({
    description: 'The six-digit code sent by SMS at login',
    example: '012345',
    required: true,
  })
  // A number loses its leading zeros: 12345 is the code 012345.
  @Transform(({ obj }: { obj: { otp?: unknown } }) =>
    typeof obj.otp === 'number' && Number.isInteger(obj.otp) && obj.otp >= 0
      ? String(obj.otp).padStart(6, '0')
      : obj.otp,
  )
  @IsString()
  @Matches(/^\d{6}$/, { message: 'otp must be a six-digit code' })
  otp: string;
}
