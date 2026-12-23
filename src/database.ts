import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client';

const TIMEOUT_MS = 2000;
// /status is public: at most one query per second reaches the database.
const READY_CACHE_MS = 1000;

export const createDatabase = (connectionString: string) => {
  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString, connectionTimeoutMillis: TIMEOUT_MS })
  });

  let ready: Promise<boolean> | undefined;
  let checkedAt = 0;
  let wasReady = true;

  const check = async (): Promise<boolean> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        prisma.$queryRaw`SELECT 1`,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('timed out')), TIMEOUT_MS);
        })
      ]);
      if (!wasReady) console.log('Database is reachable again');
      wasReady = true;
    } catch (error) {
      // The code only: driver messages can contain the host and user name.
      if (wasReady) console.error('Database is not reachable:', (error as { code?: string }).code ?? 'timeout');
      wasReady = false;
    } finally {
      clearTimeout(timer);
    }
    return wasReady;
  };

  const isReady = (): Promise<boolean> => {
    const now = Date.now();
    if (!ready || now - checkedAt >= READY_CACHE_MS) {
      checkedAt = now;
      ready = check();
    }
    return ready;
  };

  return { prisma, isReady };
};
