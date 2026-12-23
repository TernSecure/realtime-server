#!/usr/bin/env node
// Makes the Ed25519 keys that sign client tokens. Needs only Node: no install.
// The output holds a PRIVATE key: send it straight to Secret Manager, never to a
// file or a terminal. Steps: README.md, "Signing keys".
//
//   signing-keys.mjs new               a first set with one key
//   signing-keys.mjs rotate < current  a new key signs; the current one only verifies
//   signing-keys.mjs retire < current  only the signing key is kept
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

const fail = (message) => {
  console.error(`error: ${message}`);
  process.exit(1);
};

const newKey = () => {
  const { kty, crv, x, d } = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  return { kty, crv, kid: `${new Date().toISOString().slice(0, 10)}-${randomBytes(4).toString('hex')}`, x, d };
};

const readCurrent = () => {
  let keys;
  try {
    keys = JSON.parse(readFileSync(0, 'utf8')).keys;
  } catch {
    fail('the current keys on standard input are not valid JSON');
  }
  if (!Array.isArray(keys) || !keys[0]?.d) fail('the current keys have no signing key');
  return keys;
};

const command = process.argv[2];
if (!['new', 'rotate', 'retire'].includes(command) || process.argv.length !== 3) {
  fail('usage: signing-keys.mjs new | rotate | retire');
}
if (process.stdout.isTTY) fail('the output is a private key; pipe it to gcloud (see README.md)');

let keys;
if (command === 'new') {
  keys = [newKey()];
} else if (command === 'rotate') {
  keys = [newKey(), ...readCurrent().map(({ d, ...publicPart }) => publicPart)];
} else {
  keys = [readCurrent()[0]];
}
console.error(`signs: ${keys[0].kid}; only verifies: ${keys.slice(1).map((key) => key.kid).join(', ') || 'none'}`);
process.stdout.write(JSON.stringify({ keys }));
