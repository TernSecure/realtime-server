import type { Redis } from 'ioredis';
import type { ChatScope, ChatStore, MessageRow, NewMember, NewRoom, RoomRow, RoomState } from './chatStore';
import type { Deliver } from './delivery';
import { readProfiles } from './profiles';
import { writeCursor } from './validation';

/** One connection of a signed-in user. It gets the reply, so events go to the others only. */
export interface Caller extends ChatScope {
  userId: string;
  socketId: string;
}

/** The chat API, used by the socket events and by the server API. Contract: docs/chat-api.md. */
export const createChatService = (store: ChatStore, redis: Redis, deliver: Deliver) => {
  /** Adds names and avatars. `key` stays out: only the app's backend sees it. */
  const present = async (scope: ChatScope, rooms: RoomRow[]) => {
    const userIds = new Set(rooms.flatMap(({ members }) => members.filter(({ kind }) => kind === 'user').map(({ userId }) => userId)));
    const profiles = await readProfiles(redis, scope, [...userIds]);
    return rooms.map(({ key, members, ...room }) => ({
      ...room,
      members: members.map((member) => ({ ...member, ...profiles.get(member.userId) }))
    }));
  };

  const presentMine = async (scope: ChatScope, states: RoomState[]) => {
    const rooms = await present(scope, await store.getRooms(scope, states.map(({ roomId }) => roomId)));
    const byId = new Map(rooms.map((room) => [room.id, room]));
    return states.flatMap(({ roomId, favorite, unreadCount, lastMessage }) => {
      const room = byId.get(roomId);
      return room ? [{ ...room, favorite, unreadCount, lastMessage }] : [];
    });
  };

  const getMyRoom = async (caller: Caller, roomId: string) => {
    const [room] = await presentMine(caller, await store.getRoomStates(caller, caller.userId, { roomId }));
    return room;
  };

  const announceRoom = async (scope: ChatScope, roomId: string, exceptSocketId?: string) => {
    const [room] = await present(scope, await store.getRooms(scope, [roomId]));
    const userIds = room.members.filter(({ kind, leftAt }) => kind === 'user' && !leftAt).map(({ userId }) => userId);
    deliver(scope, userIds, 'room:updated', { room }, exceptSocketId);
  };

  const announceMessage = async (scope: ChatScope, event: 'message:new' | 'message:updated', message: MessageRow, exceptSocketId?: string) =>
    deliver(scope, await store.getRecipients(message.roomId), event, { message }, exceptSocketId);

  const removeMember = async (scope: ChatScope, roomId: string, userId: string, caller?: Caller) => {
    await store.removeFromGroup(scope, roomId, userId, caller?.userId);
    deliver(scope, [userId], 'room:removed', { roomId }, caller?.socketId);
    await announceRoom(scope, roomId, caller?.socketId);
  };

  const postMessage = async (
    scope: ChatScope,
    roomId: string,
    senderId: string | null,
    body: string,
    options: { idempotencyKey?: string; metadata?: Record<string, unknown> },
    exceptSocketId?: string
  ) => {
    const { message, created, isFirst } = await store.saveMessage(scope, roomId, senderId, body, options);
    if (created) {
      // The other person of a direct room hears of it now.
      if (isFirst) await announceRoom(scope, roomId, exceptSocketId);
      await announceMessage(scope, 'message:new', message, exceptSocketId);
    }
    return { message, created };
  };

  const asUsers = (userIds: string[]): NewMember[] => userIds.map((userId) => ({ userId, kind: 'user' }));

  return {
    /** For the browser. */
    user: {
      openDirect: async (caller: Caller, userId: string) => {
        const { roomId } = await store.createRoom(caller, {
          type: 'direct', members: asUsers([caller.userId, userId]), createdBy: caller.userId
        });
        return { room: await getMyRoom(caller, roomId) };
      },
      createGroup: async (caller: Caller, userIds: string[], title?: string) => {
        const { roomId } = await store.createRoom(caller, {
          type: 'group', members: asUsers([...new Set([caller.userId, ...userIds])]), createdBy: caller.userId, title
        });
        await announceRoom(caller, roomId, caller.socketId);
        return { room: await getMyRoom(caller, roomId) };
      },
      listRooms: async (caller: Caller, limit: number, cursor?: { activity: Date; id: string }) => {
        const states = await store.getRoomStates(caller, caller.userId, { cursor, limit: limit + 1 });
        const page = states.slice(0, limit);
        const last = page.at(-1);
        return {
          rooms: await presentMine(caller, page),
          nextCursor: last && states.length > limit ? writeCursor({ activity: last.activity, id: last.roomId }) : null
        };
      },
      addMembers: async (caller: Caller, roomId: string, userIds: string[]) => {
        await store.addToGroup(caller, roomId, asUsers(userIds), caller.userId);
        await announceRoom(caller, roomId, caller.socketId);
        return { room: await getMyRoom(caller, roomId) };
      },
      removeMember: async (caller: Caller, roomId: string, userId: string) => {
        await removeMember(caller, roomId, userId, caller);
        return { room: await getMyRoom(caller, roomId) };
      },
      leave: async (caller: Caller, roomId: string) => {
        await removeMember(caller, roomId, caller.userId, caller);
        return {};
      },
      setFavorite: async (caller: Caller, roomId: string, favorite: boolean) => {
        await store.setFavorite(caller, caller.userId, roomId, favorite);
        return {};
      },
      markRead: async (caller: Caller, roomId: string, messageId: string) => {
        await mark(caller, roomId, messageId, true);
        const [state] = await store.getRoomStates(caller, caller.userId, { roomId });
        return { unreadCount: state?.unreadCount ?? 0 };
      },
      markDelivered: async (caller: Caller, roomId: string, messageId: string) => {
        await mark(caller, roomId, messageId, false);
        return {};
      },
      setTyping: async (caller: Caller, roomId: string, typing: boolean) => {
        await store.requireMember(caller, roomId, caller.userId);
        deliver(caller, await store.getRecipients(roomId), 'room:typing', { roomId, userId: caller.userId, typing }, caller.socketId);
      },
      listMessages: (caller: Caller, roomId: string, page: { limit: number; before?: string; after?: string }) =>
        store.listMessages(caller, caller.userId, roomId, page),
      sendMessage: async (caller: Caller, roomId: string, body: string, clientMessageId?: string) => {
        const idempotencyKey = clientMessageId && `user:${caller.userId}:${clientMessageId}`;
        const { message } = await postMessage(caller, roomId, caller.userId, body, { idempotencyKey }, caller.socketId);
        return { message };
      },
      editMessage: async (caller: Caller, messageId: string, body: string) => {
        const message = await store.editMessage(caller, caller.userId, messageId, body);
        await announceMessage(caller, 'message:updated', message, caller.socketId);
        return { message };
      },
      deleteMessage: async (caller: Caller, messageId: string) => {
        const { message, changed } = await store.deleteMessage(caller, caller.userId, messageId);
        if (changed) await announceMessage(caller, 'message:updated', message, caller.socketId);
        return { message };
      }
    },

    /** For the app's backend, which may change every room of the app. */
    app: {
      createRoom: async (scope: ChatScope, room: NewRoom) => {
        const { roomId, created } = await store.createRoom(scope, room);
        if (created && room.type === 'group') await announceRoom(scope, roomId);
        return { created, ...(await getForApp(scope, roomId)) };
      },
      addMembers: async (scope: ChatScope, roomId: string, members: NewMember[]) => {
        await store.addToGroup(scope, roomId, members);
        await announceRoom(scope, roomId);
        return getForApp(scope, roomId);
      },
      removeMember: async (scope: ChatScope, roomId: string, userId: string) => {
        await removeMember(scope, roomId, userId);
        return getForApp(scope, roomId);
      },
      postMessage: (
        scope: ChatScope,
        roomId: string,
        senderId: string | null,
        body: string,
        { idempotencyKey, metadata }: { idempotencyKey?: string; metadata?: Record<string, unknown> }
      ) => postMessage(scope, roomId, senderId, body, { idempotencyKey: idempotencyKey && `app:${idempotencyKey}`, metadata }),
      updateMetadata: async (scope: ChatScope, messageId: string, metadata: Record<string, unknown>) => {
        const message = await store.mergeMetadata(scope, messageId, metadata);
        await announceMessage(scope, 'message:updated', message);
        return { message };
      }
    }
  };

  async function mark(caller: Caller, roomId: string, messageId: string, read: boolean) {
    const { changed, ...receipt } = await store.markUpTo(caller, caller.userId, roomId, messageId, { read });
    if (!changed) return;
    deliver(caller, await store.getRecipients(roomId), 'room:receipt', { roomId, userId: caller.userId, ...receipt }, caller.socketId);
  }

  async function getForApp(scope: ChatScope, roomId: string) {
    const row = await store.getRoom(scope, roomId);
    const [room] = await present(scope, [row]);
    return { room: { ...room, key: row.key } };
  }
};

export type ChatService = ReturnType<typeof createChatService>;
