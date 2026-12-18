import { ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsUUID,
  IsNotEmpty,
  IsString,
  IsOptional,
  IsArray,
  ArrayMaxSize,
  ValidateNested,
  Matches,
} from 'class-validator';
import {
  ETHIOPIAN_MOBILE,
  ETHIOPIAN_MOBILE_MESSAGE,
} from 'src/common/ethiopian-phone';

/** An empty or blank optional value counts as not given. */
const blankToUndefined = ({ value }: { value: unknown }) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

/** BR01: at most 10 seats in one booking (audit F21). */
export const MAX_SEATS_PER_BOOKING = 10;

export class PassengerDTO {
  @ApiProperty({
    description: 'Full name',
    example: 'Abebe Kebede',
  })
  @IsString()
  @IsNotEmpty()
  fullName: string;
  
  @ApiProperty({
    description:
      "The passenger's own mobile number. Optional (a child or an elderly passenger may have none): the booking's contact phone is used instead (F26).",
    example: '0911223344',
    required: false,
  })
  @Transform(blankToUndefined)
  @IsOptional()
  @IsString()
  @Matches(ETHIOPIAN_MOBILE, { message: `phone ${ETHIOPIAN_MOBILE_MESSAGE}` })
  phone?: string;
  
  @ApiProperty({
    description: 'Seat number',
    example: '25',
  })
  @IsString()
  seatNumber: string;
  
  @ApiProperty({
    description: 'Passenger ID number',
    example: '254375',
  })
  @IsString()
  @IsOptional()
  idNumber: string;
}

export class CreateBookingDTO {
  @ApiProperty({
    description: 'Trip ID',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @IsUUID()
  @IsNotEmpty()
  tripId: string;

  @ApiProperty({
    description:
      'The person who books and pays; recorded as the booker and payer (F26). Required for guests; ignored when signed in as a passenger (the account is used, F28).',
    required: false,
    example: 'Abebe Kebede',
  })
  @IsOptional()
  @IsString()
  contactPersonName?: string;

  @ApiProperty({
    description:
      "The contact person's mobile number: identifies the booker and receives the SMS of passengers without a phone (F26). Required for guests; ignored when signed in as a passenger (F28).",
    example: '0911687411',
    required: false,
  })
  @IsOptional()
  @IsString()
  @Matches(ETHIOPIAN_MOBILE, {
    message: `contactPersonPhone ${ETHIOPIAN_MOBILE_MESSAGE}`,
  })
  contactPersonPhone?: string;

  @ApiProperty({
    description: 'List of passengers and their seat number',
    type: 'array',
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          idNumber: { type: 'string', nullable: true },
          fullName: { type: 'string', nullable: false },
          phone: { type: 'string', nullable: true },
          seatNumber: { type: 'string', nullable: true },
        },
      },
    },
    example: [
        { idNumber: '12345', fullName: 'Abebe Kebede', phone: '0911687411', seatNumber: '12', },
        { idNumber: '54321', fullName: 'Kebede Abebe', phone: '0911687411', seatNumber: '21', },
    ],
  })
  @IsArray()
  @ArrayMaxSize(MAX_SEATS_PER_BOOKING, {
    message: `At most ${MAX_SEATS_PER_BOOKING} seats can be booked at once.`,
  })
  @ValidateNested({ each: true })
  @Type(() => PassengerDTO)
  passengers: PassengerDTO[];
}
