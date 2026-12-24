import { Server, Socket } from 'socket.io';
import { createServer } from 'http';
import express = require('express'); 
import { Redis } from 'ioredis';
import { createAdapter } from "@socket.io/redis-adapter";
import { 
  handlePresence,
  handleChat,
  handleConnection,
  logNetworkAddresses
} from './socket/';
import type {
  ServerToClientEvents,
  ClientToServerEvents,
  SocketData,
  TypedSocket,
} from './types'
import { socketMiddleware, initializeEncryption} from './middleware';
import { createTokenRoutes } from './api/tokens';
import { createRateLimit } from './auth/rateLimit';
import { loadSigningKeys } from './auth/signingKeys';
import { createStatusRouter } from './routes/status';
import { createDatabase } from './database';
import { createChatStore } from './chat/chatStore';
import { createChatService } from './chat/chatService';
import { createDelivery } from './chat/delivery';
import { createChatRoutes } from './api/chat';
import { requireApp } from './auth/requireApp';
import { ADMIN_UI_ORIGIN, readAdminUiConfig, setupAdminUi } from './adminUi';
import dotenv from 'dotenv';

dotenv.config();


const redisUrl = process.env.REDIS_URL;

if (!redisUrl) {
  throw new Error('redis url is not defined in the environment variables');
}

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error('DATABASE_URL is not defined in the environment variables');
}

const adminUiConfig = readAdminUiConfig();

const DEFAULT_CORS_ORIGINS = [
  "http://localhost:3000",
  "http://10.162.0.6",
  "https://auth-test-one-chi.vercel.app",
  ...(adminUiConfig ? [ADMIN_UI_ORIGIN] : [])
];

const parseIntEnv = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
  }
  return value;
};

// Per app. After a restart every client reconnects within a few seconds, so keep
// the connection limit above the number of users an app has online.
const TOKENS_PER_MINUTE = parseIntEnv('TOKENS_PER_MINUTE', 600);
const CONNECTIONS_PER_MINUTE = parseIntEnv('CONNECTIONS_PER_MINUTE', 1200);
// The server API for app backends, per app; and the chat events, per user.
const API_REQUESTS_PER_MINUTE = parseIntEnv('API_REQUESTS_PER_MINUTE', 600);
const CHAT_REQUESTS_PER_MINUTE = parseIntEnv('CHAT_REQUESTS_PER_MINUTE', 120);
const PORT = parseIntEnv('PORT', 3000);
const SHUTDOWN_TIMEOUT_MS = parseIntEnv('SHUTDOWN_TIMEOUT_MS', 10000);
const CORS_ORIGINS = process.env.CORS_ORIGINS?.trim()
  ? process.env.CORS_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean)
  : DEFAULT_CORS_ORIGINS;


interface ServerConfig {
  adapter: ReturnType<typeof createAdapter>;
  transports: ('websocket' | 'polling')[];
  cors: {
    origin: string[];
    credentials: boolean;
  };
  connectionStateRecovery: {
    maxDisconnectionDuration: number;
    skipMiddlewares: boolean;
  };
  pingTimeout: number;
  pingInterval: number;
  connectTimeout: number;
}

const app = express();
const httpServer = createServer(app);
const redisPub = new Redis(redisUrl);
const redisSub = redisPub.duplicate();
const database = createDatabase(databaseUrl);
const signingKeys = loadSigningKeys();

redisPub.on('error', (err) => {
  console.error('Redis Error:', err);
});

const serverConfig: ServerConfig = {
  adapter: createAdapter(redisPub, redisSub),
  transports: ['websocket', 'polling'],
  cors: {
    origin: CORS_ORIGINS,
    credentials: true
  },
  connectionStateRecovery: {
    maxDisconnectionDuration: 2 * 60 * 1000,
    // The default (true) would let a recovered connection skip the token check.
    skipMiddlewares: false,
  },
  pingTimeout: 60000,
  pingInterval: 25000,
  connectTimeout: 10000
};


const io = new Server<
  ClientToServerEvents,
  ServerToClientEvents,
  SocketData
>(httpServer, serverConfig);


const chatService = createChatService(createChatStore(database.prisma), redisPub, createDelivery(io));
const allowChatRequest = createRateLimit(redisPub, 'chat', CHAT_REQUESTS_PER_MINUTE);

app.use(createTokenRoutes({
  redis: redisPub,
  signingKeys,
  authenticate: requireApp(
    database.prisma, createRateLimit(redisPub, 'tokens', TOKENS_PER_MINUTE), 'Too many token requests')
}));
app.use(createChatRoutes(chatService, requireApp(
  database.prisma, createRateLimit(redisPub, 'api', API_REQUESTS_PER_MINUTE), 'Too many requests')));
app.use(createStatusRouter(database.isReady));

app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  // A body that is not valid JSON or is too large; its content stays out of the logs.
  if (err.status >= 400 && err.status < 500) {
    res.status(err.status).json({ error: 'Invalid request body' });
    return;
  }
  console.error('Error:', err);
  res.status(500).json({ error: 'Internal Server Error' });
});

// Add 404 handler for unmatched routes
app.use((req, res) => {
  res.status(404).json({ error: 'Not Found' });
});

if (adminUiConfig) {
  setupAdminUi(io, adminUiConfig);
}

//const HEARTBEAT_INTERVAL = 30000;
//const PRESENCE_TIMEOUT = 60000;


io.use(socketMiddleware(signingKeys, createRateLimit(redisPub, 'connections', CONNECTIONS_PER_MINUTE)));


const pendingDisconnects = new Set<Promise<void>>();

io.on("connection", (socket: Socket<TypedSocket>) => {
  console.log("Client connected:", socket.id);

  const connectionHandler = handleConnection(io, socket, redisPub);
  const presenceHandler = handlePresence(io, socket, redisPub);
  handleChat(socket, chatService, allowChatRequest);

  
  presenceHandler.enterPresence()
    .catch((err) => console.error('Entering presence failed:', socket.id, err));

  socket.onAny((event) => {
    if (socket.listeners(event).length === 0) {
      console.log(`missing handler for event ${event}`);
    }
  });


  socket.on('disconnect', (reason) => {
    const cleanup = onDisconnect(reason)
      .catch((err) => console.error('Disconnect cleanup failed:', socket.id, err))
      .finally(() => pendingDisconnects.delete(cleanup));
    pendingDisconnects.add(cleanup);
  });

  const onDisconnect = async (reason: string) => {
    console.log('Client disconnected:', socket.id, reason);

    // A server shutdown is treated like a dropped connection: clients reconnect
    // to the next instance, so presence is kept (as before, when
    // the process was killed without cleanup).
    if (reason === 'transport close' || reason === 'ping timeout' || reason === 'server shutting down') {
      await presenceHandler.cleanup(false);

      console.log(`Client ${socket.id} disconnected due to ${reason}`);
    } else {
    const { isLastSocket } = await connectionHandler.cleanup();
    await presenceHandler.cleanup(isLastSocket);

    console.log(`Client with socket: ${socket.id} disconnected`);
  }
  };
});


// Nothing is served before the signing keys and the encryption key pair are loaded.
Promise.all([signingKeys, initializeEncryption(redisPub)]).then(
  () => {
    if (shuttingDown) return;
    httpServer.listen(PORT, () => {
      logNetworkAddresses(PORT);
    });
  },
  (error: Error) => {
    console.error('Startup failed:', error.message);
    process.exit(1);
  }
);

let shuttingDown = false;

const shutdown = (signal: NodeJS.Signals) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received. Closing server...`);

  // Must stay below the container stop timeout (stop_grace_period in the compose files).
  const forceExit = setTimeout(() => {
    console.error(`Shutdown did not finish within ${SHUTDOWN_TIMEOUT_MS}ms. Forcing exit.`);
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();

  // io.close() closes every socket and then the HTTP server; httpServer.close()
  // alone would wait for live WebSockets forever.
  io.close(async () => {
    await Promise.allSettled([...pendingDisconnects]);
    await Promise.allSettled([redisPub.quit(), redisSub.quit(), database.prisma.$disconnect()]);
    console.log('Server closed');
    process.exit(0);
  });
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
