import type { Server } from 'socket.io';
import { instrument } from '@socket.io/admin-ui';

export const ADMIN_UI_ORIGIN = 'https://realtime-admin.ternsecure.com';

const BCRYPT_HASH = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

export interface AdminUiConfig {
  username: string;
  passwordHash: string;
  mode: 'development' | 'production';
  readonly: boolean;
}

/**
 * Reads the ADMIN_UI_* variables. Returns null when the admin UI is off (the
 * default). Throws when it is on without valid credentials; the messages never
 * contain the values.
 */
export const readAdminUiConfig = (env: NodeJS.ProcessEnv = process.env): AdminUiConfig | null => {
  if (env.ADMIN_UI_ENABLED?.trim() !== 'true') return null;

  const username = env.ADMIN_UI_USERNAME?.trim();
  const passwordHash = env.ADMIN_UI_PASSWORD_HASH?.trim();
  if (!username) {
    throw new Error('ADMIN_UI_USERNAME is required when ADMIN_UI_ENABLED=true');
  }
  if (!passwordHash || !BCRYPT_HASH.test(passwordHash)) {
    throw new Error('ADMIN_UI_PASSWORD_HASH must be a bcrypt hash when ADMIN_UI_ENABLED=true (single-quote it in .env)');
  }

  const isDevelopment = env.NODE_ENV === 'development';
  const mode = env.ADMIN_UI_MODE?.trim() || (isDevelopment ? 'development' : 'production');
  if (mode !== 'development' && mode !== 'production') {
    throw new Error('ADMIN_UI_MODE must be "development" or "production"');
  }

  return { username, passwordHash, mode, readonly: !isDevelopment };
};

export const setupAdminUi = (io: Server<any, any, any, any>, config: AdminUiConfig): void => {
  // Must run before instrument() adds its own check: that one passes the password
  // straight to bcrypt, which throws on a non-string and would crash the process.
  io.of('/admin').use((socket, next) => {
    if (typeof socket.handshake.auth.password !== 'string') {
      socket.handshake.auth.password = '';
    }
    next();
  });

  instrument(io, {
    auth: { type: 'basic', username: config.username, password: config.passwordHash },
    mode: config.mode,
    // `mode` alone does not stop an admin from disconnecting sockets or emitting events.
    readonly: config.readonly,
  });

  console.log(`Admin UI enabled (mode: ${config.mode}, read-only: ${config.readonly})`);
};
