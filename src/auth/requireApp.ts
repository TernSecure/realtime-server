import type { RequestHandler, Response } from 'express';
import type { PrismaClient } from '../generated/prisma/client';
import { scopeOf } from '../scope';
import { findAppBySecret } from './appKeys';
import type { RateLimit } from './rateLimit';

export const appIdOf = (res: Response): string => res.locals.appId;

/** Lets a request through only with a valid app secret, and within the app's rate limit. */
export const requireApp = (prisma: PrismaClient, allowRequest: RateLimit, limitMessage: string): RequestHandler =>
  async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    try {
      const secret = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
      const appId = secret ? await findAppBySecret(prisma, secret) : null;
      if (!appId) {
        res.status(401).json({ error: 'Invalid app secret', code: 'invalid_secret' });
        return;
      }
      if (!(await allowRequest(scopeOf({ appId })))) {
        res.status(429).set('Retry-After', '60').json({ error: limitMessage, code: 'rate_limited' });
        return;
      }
      res.locals.appId = appId;
      next();
    } catch (error) {
      // The code only: database messages can contain the host and user name.
      console.error('App check failed:', (error as { code?: string }).code ?? (error as Error).name);
      res.status(503).json({ error: 'Service unavailable', code: 'server_error' });
    }
  };
