/** Manages the apps that may use the service. Usage: node dist/cli/apps.js (no arguments). */
import { randomBytes } from 'node:crypto';
import dotenv from 'dotenv';
import { createAppSecret } from '../auth/appKeys';
import { createDatabase } from '../database';

dotenv.config();

const USAGE = `Usage:
  apps create <name>              create an app and its first key
  apps list                       apps and their keys (never the secrets)
  apps add-key <app id> <label>   add a key, for example to replace one
  apps revoke-key <key prefix>    stop a key; tokens already issued work until they expire
  apps disable <app id>           refuse every key of the app
  apps enable <app id>`;

const printSecret = (secret: string) => {
  console.error('App secret. It is shown only once and goes in the app\'s server settings, never in the browser:');
  console.log(secret);
};

const main = async (): Promise<void> => {
  const [command, ...args] = process.argv.slice(2);
  const [first, second] = args.map((arg) => arg.trim());
  const expected: Record<string, number> = {
    create: 1, list: 0, 'add-key': 2, 'revoke-key': 1, disable: 1, enable: 1
  };
  if (!command || !Object.hasOwn(expected, command) || args.length !== expected[command] || args.some((arg) => !arg.trim())) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not defined');

  const { prisma } = createDatabase(process.env.DATABASE_URL);
  try {
    switch (command) {
      case 'create': {
        const { secret, prefix, hash } = createAppSecret();
        const app = await prisma.app.create({
          data: {
            id: `app_${randomBytes(8).toString('hex')}`,
            name: first,
            keys: { create: { prefix, hash, label: 'first key' } }
          }
        });
        console.error(`Created ${app.id} (${app.name}) with key ${prefix}`);
        printSecret(secret);
        break;
      }
      case 'list': {
        const apps = await prisma.app.findMany({ include: { keys: { orderBy: { createdAt: 'asc' } } }, orderBy: { createdAt: 'asc' } });
        if (apps.length === 0) console.log('No apps');
        for (const app of apps) {
          console.log(`${app.id}  ${app.name}  ${app.status}`);
          for (const key of app.keys) {
            const state = key.revokedAt ? `revoked ${key.revokedAt.toISOString()}` : 'active';
            console.log(`  key ${key.prefix}  ${key.label}  created ${key.createdAt.toISOString()}  ${state}`);
          }
        }
        break;
      }
      case 'add-key': {
        if (!(await prisma.app.findUnique({ where: { id: first } }))) throw new Error(`no app ${first}`);
        const { secret, prefix, hash } = createAppSecret();
        await prisma.appKey.create({ data: { appId: first, prefix, hash, label: second } });
        console.error(`Added key ${prefix} to ${first}`);
        printSecret(secret);
        break;
      }
      case 'revoke-key': {
        const { count } = await prisma.appKey.updateMany({
          where: { prefix: first, revokedAt: null },
          data: { revokedAt: new Date() }
        });
        if (count === 0) throw new Error(`no active key ${first}`);
        console.log(`Revoked key ${first}`);
        break;
      }
      case 'disable':
      case 'enable': {
        const status = command === 'disable' ? 'disabled' : 'active';
        const { count } = await prisma.app.updateMany({ where: { id: first }, data: { status } });
        if (count === 0) throw new Error(`no app ${first}`);
        console.log(`${first} is ${status}`);
        break;
      }
    }
  } finally {
    await prisma.$disconnect();
  }
};

main().catch((error) => {
  // Database errors: the code only, their messages can contain the host and user name.
  console.error('error:', error.code ?? error.message);
  process.exitCode = 1;
});
