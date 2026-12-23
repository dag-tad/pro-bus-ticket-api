import { Logger } from '@nestjs/common';
import Redis from 'ioredis';

const logger = new Logger('Redis');

export const REDIS_CLIENT = 'REDIS_CLIENT';

export const RedisProvider = {
  provide: REDIS_CLIENT,
  useFactory: () => {
    const client = new Redis(process.env.REDIS_HOST!);
    
    // const client = new Redis({
    //   host: process.env.REDIS_HOST,
    //   port: Number(process.env.REDIS_PORT),
    //   password: process.env.REDIS_PASSWORD || undefined,
    //   // lazyConnect: true,
    //   maxRetriesPerRequest: 3,
    // });

    client.on('connect', () => {
      logger.log('Redis connected');
    });

    // The message only: the error object can carry the connection URL (F60).
    client.on('error', (err: Error) => {
      logger.error(`Redis error: ${err.message}`);
    });

    return client;
  },
};
