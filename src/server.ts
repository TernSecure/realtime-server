import { Server, Socket } from 'socket.io';
import { createServer } from 'http';
import express = require('express'); 
import { Redis } from 'ioredis';
import { createAdapter } from "@socket.io/redis-adapter";
import { createSessionStore } from './socket/';
import { 
  handlePresence,
  handleChat,
  handleConnection,
  handleContact,
  logNetworkAddresses
} from './socket/';
import type {
  ServerToClientEvents,
  ClientToServerEvents,
  SocketData,
  TypedSocket,
} from './types'
import { socketMiddleware, initializeEncryption} from './middleware';
//import { setupAuthRoutes } from './routes';
import { setupAuthRoutes } from './api/auth';
import { createStatusRouter } from './routes/status';
import { createDatabase } from './database';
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
//const state = new SocketState();

redisPub.on('error', (err) => {
  console.error('Redis Error:', err);
});

const sessionStore = createSessionStore({
  type: 'redis',
  redis: redisPub
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use('/api', (req, res, next) => {
  console.log(`API Request: ${req.method} ${req.url}`);
  next();
});

app.use('/api/auth', setupAuthRoutes(sessionStore));
app.use(createStatusRouter(database.isReady));

app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error('Error:', err);
  res.status(500).json({ error: 'Internal Server Error' });
});

// Add 404 handler for unmatched routes
app.use((req, res) => {
  res.status(404).json({ error: 'Not Found' });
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
  },
  pingTimeout: 60000,
  pingInterval: 25000,
  connectTimeout: 10000
};


initializeEncryption(sessionStore, redisPub);

const io = new Server<
  ClientToServerEvents,
  ServerToClientEvents,
  SocketData
>(httpServer, serverConfig);


if (adminUiConfig) {
  setupAdminUi(io, adminUiConfig);
}

//const HEARTBEAT_INTERVAL = 30000;
//const PRESENCE_TIMEOUT = 60000;


io.use(socketMiddleware(sessionStore));


const pendingDisconnects = new Set<Promise<void>>();

io.on("connection", (socket: Socket<TypedSocket>) => {
  console.log("Client connected:", socket.id);

  const connectionHandler = handleConnection(io, socket, redisPub, sessionStore);
  const presenceHandler = handlePresence(io, socket, redisPub);
  const chatHandler = handleChat(io, socket, redisPub);
  const contactHandler = handleContact(io, socket);

  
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
    const session = await sessionStore.findSession(socket.data.sessionId);

    // A server shutdown is treated like a dropped connection: clients reconnect
    // to the next instance, so presence and sessions are kept (as before, when
    // the process was killed without cleanup).
    if (reason === 'transport close' || reason === 'ping timeout' || reason === 'server shutting down') {
      await Promise.all([
        sessionStore.updateConnectionStatus(socket.data.sessionId, socket.id, false),
        presenceHandler.cleanup(false),
        chatHandler.cleanup()
      ]);

      console.log(`Client ${socket.id} disconnected due to ${reason}`);
    } else {
    const { isLastSocket } = await connectionHandler.cleanup();
    await Promise.all([
      presenceHandler.cleanup(isLastSocket),
      chatHandler.cleanup(),
      contactHandler.cleanup()
    ]);

    console.log(`Client with socket: ${socket.id} disconnected`);
  }
  };
});


httpServer.listen(PORT, () => {
  logNetworkAddresses(PORT);
});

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
