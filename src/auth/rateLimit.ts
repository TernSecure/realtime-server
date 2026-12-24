import type { Redis } from 'ioredis';

const WINDOW_SECONDS = 60;

/**
 * Counts one hit in the current minute; false when it is over the limit.
 * `owner` is who the limit is for, and starts with scopeOf().
 */
export const createRateLimit = (redis: Redis, name: string, limitPerMinute: number) => async (owner: string): Promise<boolean> => {
  const window = Math.floor(Date.now() / 1000 / WINDOW_SECONDS);
  const key = `${owner}:rate:${name}:${window}`;
  const results = await redis.multi().incr(key).expire(key, WINDOW_SECONDS * 2).exec();
  const [error, count] = results?.[0] ?? [new Error('no reply from Redis'), null];
  if (error) throw error;
  return (count as number) <= limitPerMinute;
};

export type RateLimit = ReturnType<typeof createRateLimit>;
