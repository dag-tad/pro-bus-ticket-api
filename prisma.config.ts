import { config } from 'dotenv';
import { defineConfig } from 'prisma/config';

// Same env file the Nest app loads (app.module.ts).
config({
  path: `.env.${process.env.NODE_ENV ?? 'development'}`,
  quiet: true,
});

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: {
    // Migrations must not go through Neon's connection pooler: set
    // DIRECT_DB_URL to the unpooled connection string for `prisma migrate`.
    // Read-only introspection (`prisma db pull`) also works with DB_URL.
    url: process.env.DIRECT_DB_URL ?? process.env.DB_URL,
  },
});
