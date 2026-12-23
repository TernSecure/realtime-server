import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PrismaClient } from '../generated/prisma/client';

// tsk_<prefix: 12 hex, stored>_<secret: 32 random bytes, never stored>
const APP_SECRET = /^tsk_([0-9a-f]{12})_[A-Za-z0-9_-]{43}$/;

// A fast hash is enough: the secret is 32 random bytes, not a password.
const sha256 = (value: string): Buffer => createHash('sha256').update(value).digest();

export const createAppSecret = () => {
  const prefix = randomBytes(6).toString('hex');
  const secret = `tsk_${prefix}_${randomBytes(32).toString('base64url')}`;
  return { secret, prefix, hash: new Uint8Array(sha256(secret)) };
};

/** Returns the app's ID, or null for a wrong or revoked secret or a disabled app. */
export const findAppBySecret = async (prisma: PrismaClient, secret: string): Promise<string | null> => {
  const prefix = APP_SECRET.exec(secret)?.[1];
  if (!prefix) return null;

  const key = await prisma.appKey.findUnique({ where: { prefix }, include: { app: true } });
  if (!key || !timingSafeEqual(key.hash, sha256(secret))) return null;
  if (key.revokedAt || key.app.status !== 'active') return null;
  return key.appId;
};
