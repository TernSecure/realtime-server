import type { Server } from 'socket.io';
import { scopeOf } from '../scope';
import type { ChatScope } from './chatStore';

/** The Socket.IO room with all connections of one user. */
export const userRoomOf = (scope: ChatScope, userId: string): string => `${scopeOf(scope)}:user:${userId}`;

interface Delivery {
  rooms: string[];
  event: string;
  data: unknown;
  exceptSocketId?: string;
}

export type Deliver = (scope: ChatScope, userIds: string[], event: string, data: unknown, exceptSocketId?: string) => void;

/**
 * Sends an event to all connections of some users, on every server. Messages are
 * encrypted for each connection, which only the server that holds it can do. So the
 * other servers get the event through the Redis adapter and encrypt it themselves.
 */
export const createDelivery = (io: Server<any, any, any, any>): Deliver => {
  const deliverHere = ({ rooms, event, data, exceptSocketId }: Delivery): void => {
    for (const room of rooms) {
      for (const socketId of io.of('/').adapter.rooms.get(room) ?? []) {
        if (socketId !== exceptSocketId) io.of('/').sockets.get(socketId)?.emit(event, data);
      }
    }
  };

  io.on('chat:deliver', (delivery: Delivery, done: () => void) => {
    deliverHere(delivery);
    done();
  });

  return (scope, userIds, event, data, exceptSocketId) => {
    const delivery = { rooms: userIds.map((userId) => userRoomOf(scope, userId)), event, data, exceptSocketId };
    deliverHere(delivery);
    // With a callback, the adapter publishes nothing when this is the only server,
    // and handles its own errors when Redis is down.
    io.serverSideEmit('chat:deliver', delivery, () => {});
  };
};
