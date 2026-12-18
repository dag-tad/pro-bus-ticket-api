import {
  ArgumentsHost,
  BadRequestException,
  Catch,
  ConflictException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { Prisma } from 'src/generated/prisma/client';

/**
 * The HTTP error for a known Prisma error code (audit F24, enabler E4), or
 * null when the code has no client meaning. Messages are generic: they never
 * carry the query, the constraint or the values.
 */
export function prismaErrorToHttp(
  error: Prisma.PrismaClientKnownRequestError,
): HttpException | null {
  switch (error.code) {
    case 'P2002': // unique constraint
      return new ConflictException('Already exists.');
    case 'P2025': // required record not found
      return new NotFoundException('Not found.');
    case 'P2003': // foreign key: a referenced record does not exist
      return new BadRequestException('A referenced record does not exist.');
    default:
      return null;
  }
}

/**
 * Global filter for Prisma errors no service handled. Known codes become
 * 409/404/400; anything else goes to Nest's default handler, which logs it and
 * answers 500 "Internal server error" without details. HttpExceptions are not
 * caught here and keep their status and body.
 */
@Catch(Prisma.PrismaClientKnownRequestError)
export class PrismaExceptionFilter extends BaseExceptionFilter {
  catch(exception: Prisma.PrismaClientKnownRequestError, host: ArgumentsHost) {
    super.catch(prismaErrorToHttp(exception) ?? exception, host);
  }
}
