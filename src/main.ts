import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { Logger, ValidationPipe } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import cookieParser from "cookie-parser"
async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  app.use(cookieParser())
  app.enableCors({
    origin: [
      'http://localhost:3001',  // Your Next.js app
      // 'http://localhost:3000',  // For testing
      'https://pro-bus-ticket-ei1wws7vq-dag-tads-projects.vercel.app/', 
      'https://pro-bus-ticket.vercel.app/'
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
      enableImplicitConversion: true 
    },
      forbidNonWhitelisted: false,
    }),
  );

  // F53 (user decision): the API documentation is not served in production.
  if (process.env.NODE_ENV !== 'production') {
    const config = new DocumentBuilder()
      .setTitle('API Documentation')
      .setDescription('API documentation for B-Ticketing')
      .setVersion('1.0')
      .addTag('Booking', 'Integrated bus booking system')
      .addBearerAuth(
        {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          in: 'header',
        },
        'accessToken',
      )
      .build();

    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('docs', app, document);
  }

  await app.listen(process.env.PORT ?? 3001, () => {
    new Logger('Bootstrap').log(
      `Pro-bus is running on ${process.env.PORT ?? 3001}`,
    );
  });

  process.on('SIGTERM', async () => {
    await app.close();
    process.exit(0);
  });
  process.on('SIGINT', async () => {
    await app.close();
    process.exit(0);
  });
}
bootstrap();
