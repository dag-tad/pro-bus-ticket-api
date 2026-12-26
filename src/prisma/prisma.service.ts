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
 * Every transaction's limits, unless a call passes its own. Prisma's default
 * `maxWait` (2 s) includes getting a connection: after a pause, the pool opens
 * a new TLS connection to Neon (and Neon may first wake its compute), which
 * can take longer, and the request failed with P2028 "Unable to start a
 * transaction in the given time". The booking services already used these.
 */
export const DEFAULT_TRANSACTION_OPTIONS = {
  maxWait: 10_000,
  timeout: 30_000,
} as const;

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
    super({
      adapter: new PrismaPg(buildPoolConfig(url)),
      transactionOptions: DEFAULT_TRANSACTION_OPTIONS,
    });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
    this.logger.log('Prisma connected');
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
