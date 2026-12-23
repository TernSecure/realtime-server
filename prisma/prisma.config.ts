import path from 'node:path';
import dotenv from 'dotenv';
import { defineConfig } from 'prisma/config';

// Local runs read the repo's .env; in containers DATABASE_URL is already set.
dotenv.config({ path: path.join(__dirname, '..', '.env'), quiet: true });

export default defineConfig({
  schema: 'schema.prisma',
  migrations: { path: 'migrations' },
  // `prisma generate` never connects, so the URL may be missing there.
  datasource: { url: process.env.DATABASE_URL ?? '' },
});
