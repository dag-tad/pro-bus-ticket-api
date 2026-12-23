// ts-jest compiles this file without the project-wide declarations, so name the one it needs.
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./types/cookie-parser.d.ts" />
import { INestApplication, ValidationPipe } from '@nestjs/common';
import cookieParser from 'cookie-parser';

/**
 * The HTTP setup every instance of the API gets: cookies, CORS and input
 * validation. main.ts calls it, and the app-module test calls it too (F63),
 * so the tests run the same pipeline as production.
 */
export function configureApp(app: INestApplication): void {
  app.use(cookieParser());
  app.enableCors({
    origin: [
      'http://localhost:3001', // Your Next.js app
      // 'http://localhost:3000',  // For testing
      'https://pro-bus-ticket-ei1wws7vq-dag-tads-projects.vercel.app/',
      'https://pro-bus-ticket.vercel.app/',
    ],
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization'],
  });

  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      transformOptions: {
        enableImplicitConversion: true,
      },
      forbidNonWhitelisted: false,
    }),
  );
}
