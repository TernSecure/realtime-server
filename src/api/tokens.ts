import express, { type RequestHandler } from 'express';
import type { Redis } from 'ioredis';
import type { PrismaClient } from '../generated/prisma/client';
import { findAppBySecret } from '../auth/appKeys';
import type { RateLimit } from '../auth/rateLimit';
import type { SigningKeys } from '../auth/signingKeys';
import { isTenantId, isUserId, issueToken } from '../auth/tokens';
import { scopeOf } from '../scope';
import { CLIENT_ADDITIONAL_DATA_PREFIX, type ClientMetaData } from '../types';

interface TokenRoutesOptions {
  prisma: PrismaClient;
  redis: Redis;
  signingKeys: Promise<SigningKeys>;
  allowToken: RateLimit;
}

type Profile = Pick<ClientMetaData, 'name' | 'avatar'>;

const isOptionalText = (value: unknown, maxLength: number) =>
  value === undefined || (typeof value === 'string' && value.length <= maxLength);

const isProfile = (value: any): value is Profile =>
  typeof value === 'object' && value !== null && !Array.isArray(value) &&
  isOptionalText(value.name, 200) && isOptionalText(value.avatar, 2048);

export const createTokenRoutes = ({ prisma, redis, signingKeys, allowToken }: TokenRoutesOptions) => {
  const router = express.Router();

  /** Called only by an app's backend: exchanges the app secret for a token of one user. */
  const postToken: RequestHandler = async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const secret = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
      const appId = secret ? await findAppBySecret(prisma, secret) : null;
      if (!appId) {
        res.status(401).json({ error: 'Invalid app secret' });
        return;
      }
      if (!(await allowToken(appId))) {
        res.status(429).set('Retry-After', '60').json({ error: 'Too many token requests' });
        return;
      }

      const { userId, tenantId, profile } = req.body ?? {};
      if (!isUserId(userId)) {
        res.status(400).json({ error: 'userId is required: 1 to 128 letters, digits or . @ | -' });
        return;
      }
      if (tenantId !== undefined && !isTenantId(tenantId)) {
        res.status(400).json({ error: 'tenantId must be 1 to 128 letters, digits or . _ -' });
        return;
      }
      if (profile !== undefined && !isProfile(profile)) {
        res.status(400).json({ error: 'profile must be { name?, avatar? }, at most 200 and 2048 characters' });
        return;
      }

      const result = await issueToken(await signingKeys, { appId, tenantId, userId });
      if (profile) {
        const data: ClientMetaData = { uid: userId, name: profile.name, avatar: profile.avatar };
        await redis.set(`${scopeOf({ appId, tenantId })}:${CLIENT_ADDITIONAL_DATA_PREFIX}${userId}`, JSON.stringify(data));
      }
      res.status(200).json(result);
    } catch (error) {
      // The code only: database messages can contain the host and user name.
      console.error('Token request failed:', (error as { code?: string }).code ?? (error as Error).name);
      res.status(503).json({ error: 'Service unavailable' });
    }
  };

  const getJwks: RequestHandler = async (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300').json((await signingKeys).jwks);
  };

  router.post('/v1/tokens', express.json({ limit: '10kb' }), postToken);
  router.get('/.well-known/jwks.json', getJwks);
  return router;
};
