import { Server, Socket } from 'socket.io';
import { Redis } from 'ioredis';
import type { SocketData } from '../../types';
import {
  CLIENT_SOCKETS_PREFIX,
  SOCKET_MAP_PREFIX,
  CLIENTS_KEY
} from '../../types'
import { getServerPublicKey, encryptMessage, decryptMessage } from '../../middleware';
import { scopeOf } from '../../scope';
import { safeHandler } from '../safeHandler';

const SOCKET_MAP_TTL = 3431

/**
 * Sends every event encrypted in the `binary` envelope, and unpacks the
 * envelopes that the client sends.
 */
function setupBinaryTransmission(socket: Socket<any, any, any, SocketData>) {
  const { clientPublicKey } = socket.data;
  const originalEmit = socket.emit;

  socket.emit = function(event: any, ...args: any[]): boolean {
    return originalEmit.call(socket, 'binary', encryptMessage(clientPublicKey, event, args[0]), true);
  };

  socket.on('binary', safeHandler('binary', (data: Buffer | ArrayBuffer, isEncrypted: boolean) => {
    try {
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
      const message = isEncrypted ? decryptMessage(clientPublicKey, buffer) : JSON.parse(buffer.toString());
      if (!message) {
        console.warn(`Could not decrypt a message from socket ${socket.id}`);
        return;
      }

      const { event, data: messageData } = message;
      console.log(`Received ${isEncrypted ? 'encrypted' : 'unencrypted'} binary message for event: ${event}`);
      socket.listeners(event).forEach(handler => {
        try {
          handler(messageData);
        } catch (handlerError) {
          console.error(`Error in handler for ${event}:`, handlerError);
        }
      });
    } catch (error) {
      console.error('Error processing binary message:', error);
    }
  }));
}

export const handleConnection = (
  io: Server,
  socket: Socket<any, any, any, SocketData>,
  redis: Redis
) => {
  const { appId, tenantId, userId, socketId } = socket.data;
  const scope = scopeOf(socket.data);

  // The first event, and the only one in clear: the client needs this key to read the others.
  socket.emit('session', { serverPublicKey: getServerPublicKey() });
  setupBinaryTransmission(socket);

  // Store socket mapping in Redis
  const socketMapKey = `${scope}:${SOCKET_MAP_PREFIX}${socketId}`;
  const clientSocketsKey = `${scope}:${CLIENT_SOCKETS_PREFIX}${userId}`;
  const clientsKey = `${scope}:${CLIENTS_KEY}`;

  Promise.all([
    // Map socket to its user
    redis.hset(socketMapKey, { appId, tenantId: tenantId ?? '', userId, socketId }),
    redis.expire(socketMapKey, SOCKET_MAP_TTL),
    
    // Add socket to the user's socket list
    redis.sadd(clientSocketsKey, socketId),
    
    // Add the user to the scope's client list
    redis.sadd(clientsKey, userId)
  ]).catch(err => {
    console.error('Redis connection state error:', err);
  });

  socket.join(scope);

  return {
    cleanup: async () => {
      console.log(`Client ${userId} disconnecting, cleaning up...`);
      
      try {
        // Get remaining sockets for this client
        const remainingSockets = await redis.srem(clientSocketsKey, socketId)
          .then(() => redis.smembers(clientSocketsKey));
        
        const isLastSocket = remainingSockets.length === 0;

        if (isLastSocket) {
          // Redis removes a set with its last member
          await redis.srem(clientsKey, userId);
        }

        // Always clean up socket mapping
        await redis.del(socketMapKey);
        
        console.log('Cleanup completed for client:', userId);
        
        return { isLastSocket };
      } catch (err) {
        console.error('Redis cleanup error:', err);
        return { isLastSocket: false };
      }
    }
  };
};
