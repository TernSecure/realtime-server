import { Socket } from 'socket.io';
import type { RateLimit } from '../auth/rateLimit';
import type { SigningKeys } from '../auth/signingKeys';
import { TokenError, verifyToken } from '../auth/tokens';
import { scopeOf } from '../scope';
import type { SocketData } from '../types';
import { isPublicKey } from './encryption';

/** What the client gets in `connect_error`: `error.message` and `error.data.code`. */
const refusal = (code: string, message: string): Error =>
  Object.assign(new Error(`Authentication failed: ${message}`), { data: { code } });

/**
 * Socket authentication: `auth: { token, clientPublicKey }`. The token comes from
 * POST /v1/tokens; the public key is the client's half of the message encryption.
 */
export const socketMiddleware = (signingKeys: Promise<SigningKeys>, allowConnection: RateLimit) => async (
  socket: Socket<any, any, any, SocketData>,
  next: (err?: Error) => void
): Promise<void> => {
  const { token, clientPublicKey } = socket.handshake.auth;
  try {
    const { appId, tenantId, userId } = await verifyToken(await signingKeys, token);

    if (!isPublicKey(clientPublicKey)) {
      return next(refusal('public_key_invalid', 'Missing or invalid clientPublicKey'));
    }
    if (!(await allowConnection(scopeOf({ appId })))) {
      console.log(`Connection rejected: app ${appId} is over its connection limit`);
      return next(refusal('rate_limited', 'Too many connections'));
    }

    // The token itself stays out of socket.data, which the admin UI shows.
    socket.data = { appId, tenantId, userId, socketId: socket.id, clientPublicKey };
    next();
  } catch (error) {
    if (error instanceof TokenError) {
      console.log('Connection rejected:', error.code);
      return next(refusal(error.code, error.message));
    }
    console.error('Connection check failed:', (error as Error).name);
    next(refusal('server_error', 'Service unavailable'));
  }
};
