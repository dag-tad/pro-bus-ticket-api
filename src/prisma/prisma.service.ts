import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import type { PoolConfig } from 'pg';
import { PrismaClient } from '../generated/prisma/client';

/**
 * Pool settings for the `pg` driver adapter.
 *
 * When the URL carries `sslmode` (Neon URLs do), `pg` takes TLS settings from it.
 * When it does not, TLS is still required and the server certificate is verified.
 * (The TypeORM configuration disables certificate verification; it is not copied here.)
 */
export function buildPoolConfig(connectionString: string): PoolConfig {
  const hasSslMode = /[?&]sslmode=/i.test(connectionString);
  return hasSslMode
    ? { connectionString }
    : { connectionString, ssl: { rejectUnauthorized: true } };
}

/**
 * The application's single Prisma client (PRISMA_MIGRATION_PLAN.md step 3).
 * Uses the pooled `DB_URL`; migrations use `DIRECT_DB_URL` through prisma.config.ts.
 */
@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PrismaService.name);

  constructor(config: ConfigService) {
    const url = config.get<string>('DB_URL');
    if (!url) {
      throw new Error('DB_URL is not set');
    }
    super({ adapter: new PrismaPg(buildPoolConfig(url)) });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
    this.logger.log('Prisma connected');
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
