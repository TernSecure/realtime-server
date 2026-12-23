import { box, randomBytes } from 'tweetnacl';
import { encodeBase64, decodeBase64, encodeUTF8, decodeUTF8 } from 'tweetnacl-util';
import { Redis } from 'ioredis';

let serverKeyPair = box.keyPair();

const SERVER_KEYS_KEY = 'server:keypair';

export const initializeEncryption = async (redis: Redis): Promise<void> => {
  const storedKeys = await redis.get(SERVER_KEYS_KEY);
  if (storedKeys) {
    try {
      const { publicKey, secretKey } = JSON.parse(storedKeys);
      serverKeyPair = {
        publicKey: decodeBase64(publicKey),
        secretKey: decodeBase64(secretKey)
      };
      console.log('Loaded existing server keypair');
      return;
    } catch {
      console.error('The stored server keypair is not readable, generating a new one');
    }
  }

  serverKeyPair = box.keyPair();
  await redis.set(SERVER_KEYS_KEY, JSON.stringify({
    publicKey: encodeBase64(serverKeyPair.publicKey),
    secretKey: encodeBase64(serverKeyPair.secretKey)
  }));
  console.log('Generated and stored new server keypair');
};

export const getServerPublicKey = (): string => encodeBase64(serverKeyPair.publicKey);

export const isPublicKey = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  try {
    return decodeBase64(value).length === box.publicKeyLength;
  } catch {
    return false;
  }
};

/** Encrypts `{ event, data }` for one client: a one-time nonce, then the ciphertext. */
export const encryptMessage = (clientPublicKey: string, event: string, data: unknown): Buffer => {
  const nonce = randomBytes(box.nonceLength);
  const message = decodeUTF8(JSON.stringify({ event, data }));
  const encrypted = box(message, nonce, decodeBase64(clientPublicKey), serverKeyPair.secretKey);
  return Buffer.concat([nonce, encrypted]);
};

/** Returns null when the message was not encrypted by this client for this server. */
export const decryptMessage = (clientPublicKey: string, message: Uint8Array): { event: string; data: any } | null => {
  const bytes = new Uint8Array(message);
  if (bytes.length <= box.nonceLength) return null;
  const decrypted = box.open(
    bytes.subarray(box.nonceLength),
    bytes.subarray(0, box.nonceLength),
    decodeBase64(clientPublicKey),
    serverKeyPair.secretKey
  );
  return decrypted && JSON.parse(encodeUTF8(decrypted));
};
