import type { Socket } from 'socket.io';
import type { RateLimit } from '../../auth/rateLimit';
import type { ChatService } from '../../chat/chatService';
import { userRoomOf } from '../../chat/delivery';
import { ChatError, toChatError } from '../../chat/errors';
import {
  optional, readBody, readBoolean, readClientMessageId, readCursor, readId, readLimit, readTitle, readUserId, readUserIds
} from '../../chat/validation';
import type { SocketData } from '../../types';
import { safeHandler } from '../safeHandler';

type Payload = Record<string, unknown>;

const isObject = (value: unknown): value is Payload => typeof value === 'object' && value !== null && !Array.isArray(value);
const isRequestId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 64;

/** The browser's chat events. Contract: docs/chat-api.md. */
export const handleChat = (socket: Socket<any, any, any, SocketData>, { user }: ChatService, allowRequest: RateLimit) => {
  const caller = socket.data;
  const userRoom = userRoomOf(caller, caller.userId);
  socket.join(userRoom);

  /** Answers every request with one chat:reply. */
  const onRequest = (event: string, handle: (payload: Payload) => Promise<object>) => {
    socket.on(event, safeHandler(event, async (payload: unknown) => {
      const requestId = isObject(payload) && isRequestId(payload.requestId) ? payload.requestId : null;
      try {
        if (!isObject(payload) || requestId === null) {
          throw new ChatError('invalid_request', 'requestId must be text of 1 to 64 characters');
        }
        if (!(await allowRequest(userRoom))) throw new ChatError('rate_limited', 'Too many requests');
        socket.emit('chat:reply', { requestId, ok: true, data: await handle(payload) });
      } catch (error) {
        const { code, message } = toChatError(error, event);
        socket.emit('chat:reply', { requestId, ok: false, error: { code, message } });
      }
    }));
  };

  const roomIdOf = (payload: Payload) => readId(payload.roomId, 'roomId');
  const messageIdOf = (payload: Payload) => readId(payload.messageId, 'messageId');

  onRequest('room:open', async (payload) => {
    const userId = readUserId(payload.userId);
    if (userId === caller.userId) throw new ChatError('invalid_request', 'A direct room needs another user');
    return user.openDirect(caller, userId);
  });
  onRequest('room:create', async (payload) =>
    user.createGroup(caller, readUserIds(payload.userIds), optional(payload.title, readTitle)));
  onRequest('room:list', async (payload) =>
    user.listRooms(caller, readLimit(payload.limit), optional(payload.cursor, readCursor)));
  onRequest('room:add', async (payload) => user.addMembers(caller, roomIdOf(payload), readUserIds(payload.userIds)));
  onRequest('room:remove', async (payload) => {
    const userId = readUserId(payload.userId);
    if (userId === caller.userId) throw new ChatError('invalid_request', 'Use room:leave to leave a room');
    return user.removeMember(caller, roomIdOf(payload), userId);
  });
  onRequest('room:leave', async (payload) => user.leave(caller, roomIdOf(payload)));
  onRequest('room:favorite', async (payload) =>
    user.setFavorite(caller, roomIdOf(payload), readBoolean(payload.favorite, 'favorite')));
  onRequest('room:read', async (payload) => user.markRead(caller, roomIdOf(payload), messageIdOf(payload)));
  onRequest('room:delivered', async (payload) => user.markDelivered(caller, roomIdOf(payload), messageIdOf(payload)));

  onRequest('message:list', async (payload) =>
    user.listMessages(caller, roomIdOf(payload), {
      limit: readLimit(payload.limit),
      before: optional(payload.before, (id) => readId(id, 'before')),
      after: optional(payload.after, (id) => readId(id, 'after'))
    }));
  onRequest('message:send', async (payload) =>
    user.sendMessage(caller, roomIdOf(payload), readBody(payload.body), optional(payload.clientMessageId, readClientMessageId)));
  onRequest('message:edit', async (payload) => user.editMessage(caller, messageIdOf(payload), readBody(payload.body)));
  onRequest('message:delete', async (payload) => user.deleteMessage(caller, messageIdOf(payload)));

  // Has no reply: a lost "typing" does no harm. Counted apart, so that it can't block messages.
  socket.on('room:typing', safeHandler('room:typing', async (payload: unknown) => {
    try {
      if (!isObject(payload) || !(await allowRequest(`${userRoom}:typing`))) return;
      await user.setTyping(caller, roomIdOf(payload), readBoolean(payload.typing, 'typing'));
    } catch (error) {
      toChatError(error, 'room:typing');
    }
  }));
};
