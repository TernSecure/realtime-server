import { SignJWT, errors, jwtVerify } from 'jose';
import type { SigningKeys } from './signingKeys';

export const TOKEN_LIFETIME_SECONDS = 15 * 60;

// These IDs become part of Redis keys, key patterns and room names. "_" is not allowed
// in a user ID: chat room IDs join two of them with it (until VGT-120).
const USER_ID = /^[A-Za-z0-9.@|-]{1,128}$/;
const TENANT_ID = /^[A-Za-z0-9._-]{1,128}$/;

export const isUserId = (value: unknown): value is string => typeof value === 'string' && USER_ID.test(value);
export const isTenantId = (value: unknown): value is string => typeof value === 'string' && TENANT_ID.test(value);

export interface Identity {
  appId: string;
  tenantId?: string;
  userId: string;
}

export class TokenError extends Error {
  constructor(readonly code: 'token_missing' | 'token_expired' | 'token_invalid', message: string) {
    super(message);
  }
}

export const issueToken = async (keys: SigningKeys, { appId, tenantId, userId }: Identity) => {
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt + TOKEN_LIFETIME_SECONDS;
  const token = await new SignJWT({ appId, ...(tenantId && { tenantId }) })
    .setProtectedHeader({ alg: 'EdDSA', kid: keys.current.kid, typ: 'JWT' })
    .setSubject(userId)
    .setIssuedAt(issuedAt)
    .setExpirationTime(expiresAt)
    .sign(keys.current.privateKey);
  return { token, expiresAt: new Date(expiresAt * 1000).toISOString() };
};

/** Throws a TokenError unless one of our keys signed the token and it has not expired. */
export const verifyToken = async (keys: SigningKeys, token: unknown): Promise<Identity> => {
  if (typeof token !== 'string' || !token) throw new TokenError('token_missing', 'Missing token');

  try {
    const { payload } = await jwtVerify(
      token,
      ({ kid }) => {
        const key = kid === undefined ? undefined : keys.publicKeys.get(kid);
        if (!key) throw new TokenError('token_invalid', 'Invalid token');
        return key;
      },
      { algorithms: ['EdDSA'], requiredClaims: ['sub', 'iat', 'exp', 'appId'] }
    );
    const { appId, tenantId, sub: userId } = payload;
    if (typeof appId !== 'string' || !isUserId(userId) || (tenantId !== undefined && !isTenantId(tenantId))) {
      throw new TokenError('token_invalid', 'Invalid token');
    }
    return { appId, tenantId, userId };
  } catch (error) {
    if (error instanceof errors.JWTExpired) throw new TokenError('token_expired', 'Token expired');
    throw new TokenError('token_invalid', 'Invalid token');
  }
};
