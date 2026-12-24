import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { importJWK, type CryptoKey, type JWK } from 'jose';

const TIMEOUT_MS = 10_000;
const SECRET_NAME = /^projects\/[a-z0-9-]+\/secrets\/[A-Za-z0-9_-]+$/;

export interface SigningKeys {
  /** The key that signs new tokens. */
  current: { kid: string; privateKey: CryptoKey };
  /** Every key that verifies tokens, by `kid`: the current one and those being retired. */
  publicKeys: Map<string, CryptoKey>;
  /** What GET /.well-known/jwks.json returns. */
  jwks: { keys: JWK[] };
}

/**
 * Parses `{ "keys": [...] }`, a set of Ed25519 JWKs made by scripts/signing-keys.mjs.
 * The first key signs, so it needs its private part (`d`); the others only verify.
 * Error messages never contain key material.
 */
export const parseSigningKeys = async (json: string): Promise<SigningKeys> => {
  let keys: JWK[];
  try {
    keys = JSON.parse(json).keys;
  } catch {
    throw new Error('Signing keys: not valid JSON');
  }
  if (!Array.isArray(keys) || keys.length === 0) throw new Error('Signing keys: "keys" is empty');

  const publicKeys = new Map<string, CryptoKey>();
  const jwks: { keys: JWK[] } = { keys: [] };
  for (const { kty, crv, kid, x } of keys) {
    if (kty !== 'OKP' || crv !== 'Ed25519' || !kid || !x) {
      throw new Error('Signing keys: every key must be an Ed25519 JWK with a kid');
    }
    if (publicKeys.has(kid)) throw new Error(`Signing keys: duplicate kid ${kid}`);
    const jwk = { kty, crv, kid, x, alg: 'EdDSA', use: 'sig' };
    publicKeys.set(kid, (await importJWK(jwk, 'EdDSA')) as CryptoKey);
    jwks.keys.push(jwk);
  }

  const [first] = keys;
  if (!first.d) throw new Error('Signing keys: the first key has no private part');
  let privateKey: CryptoKey;
  try {
    privateKey = (await importJWK(first, 'EdDSA')) as CryptoKey;
  } catch {
    throw new Error('Signing keys: the first key is not a valid private key');
  }
  return { current: { kid: first.kid!, privateKey }, publicKeys, jwks };
};

/** Reads the newest version of the secret with the VM's service account. Nothing is written to disk. */
const readSecret = async (name: string): Promise<string> => {
  // Overridden only to test without GCP.
  const metadata = process.env.METADATA_ENDPOINT || 'http://metadata.google.internal';
  const api = process.env.SECRET_MANAGER_ENDPOINT || 'https://secretmanager.googleapis.com';

  const get = async (what: string, url: string, headers: Record<string, string>): Promise<any> => {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch((error) => {
      throw new Error(`Signing keys: ${what} is not reachable (${error.cause?.code ?? error.name})`);
    });
    if (!response.ok) throw new Error(`Signing keys: ${what} answered ${response.status}`);
    return response.json();
  };

  const { access_token: token } = await get(
    'the metadata server',
    `${metadata}/computeMetadata/v1/instance/service-accounts/default/token`,
    { 'Metadata-Flavor': 'Google' }
  );
  const { payload } = await get('Secret Manager', `${api}/v1/${name}/versions/latest:access`, {
    Authorization: `Bearer ${token}`
  });
  return Buffer.from(payload.data, 'base64').toString('utf8');
};

/**
 * SIGNING_KEYS_SECRET: production, a Secret Manager secret (projects/<project>/secrets/<name>).
 * SIGNING_KEYS: local, the JSON itself, or "generate" for a new key at every start.
 */
export const loadSigningKeys = async (env: NodeJS.ProcessEnv = process.env): Promise<SigningKeys> => {
  const secretName = env.SIGNING_KEYS_SECRET?.trim();
  if (secretName) {
    if (!SECRET_NAME.test(secretName)) {
      throw new Error('SIGNING_KEYS_SECRET must look like projects/<project>/secrets/<name>');
    }
    return parseSigningKeys(await readSecret(secretName));
  }

  const inline = env.SIGNING_KEYS?.trim();
  if (inline === 'generate') {
    console.warn('Signing keys: using a temporary key; tokens stop working when the server restarts');
    const { privateKey } = generateKeyPairSync('ed25519');
    const jwk = { ...privateKey.export({ format: 'jwk' }), kid: `temporary-${randomBytes(4).toString('hex')}` };
    return parseSigningKeys(JSON.stringify({ keys: [jwk] }));
  }
  if (inline) return parseSigningKeys(inline);

  throw new Error('SIGNING_KEYS_SECRET is not defined (for local use, set SIGNING_KEYS=generate)');
};
