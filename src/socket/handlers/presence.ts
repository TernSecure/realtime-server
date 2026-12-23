import { Server, Socket } from 'socket.io';
import { Redis } from 'ioredis';
import type { SocketData } from '../../types';
import {
  Presence,
  CLIENTS_KEY
 } from '../../types';
import { scopeOf } from '../../scope';
import { safeHandler } from '../safeHandler';

const PRESENCE_PREFIX = 'presence:';
//const PRESENCE_TTL = 70000;
const PRESENCE_TTL = 3431;

export const handlePresence = (
  io: Server,
  socket: Socket<any, any, any, SocketData>,
  redis: Redis
) => {
  const { userId } = socket.data;
  const scope = scopeOf(socket.data);
  const presenceKey = `${scope}:${PRESENCE_PREFIX}${userId}`;

  const enterPresence = async (): Promise<void> => {
    console.log(`Initializing presence for client ${userId} with socket ${socket.id}`);
    
    const presence: Presence = {
      status: 'online',
      customMessage: '',
      lastUpdated: new Date().toISOString(),
      socketId: socket.id,
    };

    await redis.hset(presenceKey, presence);
    await redis.expire(presenceKey, PRESENCE_TTL);
    
    const members = await redis.smembers(`${scope}:${CLIENTS_KEY}`);

    const existingMembers = await Promise.all(
      members.map(async (memberId) => {
        const memberPresence = await redis.hgetall(`${scope}:${PRESENCE_PREFIX}${memberId}`);
        return memberPresence ? {
          clientId: memberId,
          presence: memberPresence
        } : null;
      })
    ).then(results => results.filter(Boolean));

    socket.emit('presence:sync', existingMembers);

   console.log(`Emitting presence:enter event to ${scope}`);
   const sockets = await io.in(scope).fetchSockets();
   for (const targetSocket of sockets) {
    if (targetSocket.id !== socket.id) {
      // This will use the overridden emit method that handles encryption
      targetSocket.emit('presence:enter', { clientId: userId, presence });
    }
  }
  };

  const cleanup = async (isLastSocket: boolean): Promise<void> => {
    if (isLastSocket) {
      io.to(scope).emit('presence:leave', {
        clientId: userId
      });

      await redis.del(presenceKey);
    }
  };

  socket.on('presence:update', safeHandler('presence:update', async (rawData: any) => {
    const data = rawData?.data ? rawData.data : rawData;
    if (typeof data?.status !== 'string' || !data.status) return;
    const { status, customMessage } = data;
    
    console.log(`PRESENCE UPDATE HANDLER TRIGGERED for client ${userId}: status=${status}, message=${customMessage}`);
    const presence: Presence = {
      status,
      customMessage,
      lastUpdated: new Date().toISOString(),
      socketId: socket.id
    };

    await redis.hset(presenceKey, presence);
    await redis.expire(presenceKey, PRESENCE_TTL);
    
    console.log(`Emitting presence:update event to ${scope}`);
    const sockets = await io.in(scope).fetchSockets();
    for (const targetSocket of sockets) {
      // This will use the overridden emit method that handles encryption
      targetSocket.emit('presence:update', { clientId: userId, presence });
    }
  }));

  socket.on('presence:heartbeat', safeHandler('presence:heartbeat', async () => {
    const now = Date.now();
    await redis.hset(presenceKey, {
      lastHeartbeat: now,
      lastUpdated: new Date().toISOString()
    });
    await redis.expire(presenceKey, PRESENCE_TTL);
  }));


  return {
    enterPresence,
    cleanup
  };
};