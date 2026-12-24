import { Server, Socket } from 'socket.io';
import { Redis } from 'ioredis';
import type {
  ChatMessage,
  SocketData, 
  ClientMetaData
} from '../../types'

import { 
  CLIENT_SOCKETS_PREFIX,
  CLIENT_ADDITIONAL_DATA_PREFIX
} from '../../types';
import { scopeOf } from '../../scope';
import { safeHandler } from '../safeHandler';
import { isUserId } from '../../auth/tokens';
import { UnknownMessageError, type ChatStore, type StoredMessage } from '../../chat/chatStore';

const MAX_MESSAGE_LENGTH = 8000;
const PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const MAX_OFFSET = 10_000;

/** An error whose message the client may see. Others can contain database details. */
class ChatRequestError extends Error {}

/** The code or name only: database messages can contain the query, the host and the user name. */
const describeError = (error: unknown): string =>
  error instanceof ChatRequestError
    ? error.message
    : (error as { code?: string })?.code ?? (error as Error)?.name ?? 'unknown';

const pageSize = (limit: unknown): number =>
  Number.isInteger(limit) ? Math.min(Math.max(limit as number, 1), MAX_PAGE_SIZE) : PAGE_SIZE;

/** The chat:* events name a direct room by its two user IDs. */
const roomIdOf = (userA: string, userB: string): string => [userA, userB].sort().join('_');



export const handleChat = (
  io: Server,
  socket: Socket<any, any, any, SocketData>,
  redis: Redis,
  chatStore: ChatStore
) => {
  const { userId, socketId } = socket.data
  const scope = scopeOf(socket.data);

  const STATUS_SUBSCRIBERS_KEY = `${scope}:message_status:status_subscribers`;
  const SUBSCRIPTION_TTL = 24 * 60 * 60; // 24 hours


  socket.on('chat:subscribe_status', safeHandler('chat:subscribe_status', async () => {
    await redis.sadd(STATUS_SUBSCRIBERS_KEY, socketId);
    await redis.expire(STATUS_SUBSCRIBERS_KEY, SUBSCRIPTION_TTL);
    console.log(`Socket ${socketId} subscribed to status updates`);
  }));
  
  socket.on('chat:unsubscribe_status', safeHandler('chat:unsubscribe_status', async () => {
    await redis.srem(STATUS_SUBSCRIBERS_KEY, socketId);
    console.log(`Socket ${socketId} unsubscribed from status updates`);
  }));

  const sendStatusUpdate = async (targetSocketId: string, messageId: string, status: string) => {
    const isSubscribed = await redis.sismember(STATUS_SUBSCRIBERS_KEY, targetSocketId);    
    if (isSubscribed) {
      const targetSocket = io.sockets.sockets.get(targetSocketId);
      if (targetSocket) {
        console.log(`Sending chat:status update to socket ${targetSocketId} for message ${messageId}: ${status}`);

        targetSocket.emit('chat:status', { messageId, status });
      } else {
        console.log(`[SendStatus] Target socket not found`);
      }
    } else {
      console.log(`[SendStatus] Target not subscribed to status updates`);
    }
  };
    

  const logStatusError = (error: unknown) => console.error('Status update failed:', error);

  /** The latest profiles the app sent (POST /v1/tokens). A user without one has only a uid. */
  const getProfiles = async (userIds: string[]): Promise<Map<string, ClientMetaData>> => {
    const profiles = new Map<string, ClientMetaData>(userIds.map((uid) => [uid, { uid }]));
    if (!userIds.length) return profiles;
    try {
      const stored = await redis.mget(userIds.map((uid) => `${scope}:${CLIENT_ADDITIONAL_DATA_PREFIX}${uid}`));
      stored.forEach((json, index) => {
        if (!json) return;
        const { name, avatar } = JSON.parse(json);
        profiles.set(userIds[index], { uid: userIds[index], name, avatar });
      });
    } catch (error) {
      // Messages without names are better than no messages.
      console.error('Reading profiles failed:', describeError(error));
    }
    return profiles;
  };

  const toChatMessage = (
    { id, body, fromId, createdAt }: StoredMessage,
    otherUserId: string,
    profiles: Map<string, ClientMetaData>
  ): ChatMessage => ({
    messageId: id,
    roomId: roomIdOf(userId, otherUserId),
    message: body,
    fromId,
    timestamp: createdAt.toISOString(),
    metaData: profiles.get(fromId),
    toData: profiles.get(fromId === userId ? otherUserId : userId)
  });

  const sendStatusCheckWithTimeout = async (recipientSocketId: string, messageData: ChatMessage): Promise<boolean> => {
    try {
      const targetSocket = io.sockets.sockets.get(recipientSocketId);
      if (!targetSocket) {
        console.log('Target socket not found for delivery confirmation');
        return false;
      }

      console.log(`Sending delivery confirmation request to ${recipientSocketId} for message ${messageData.messageId}`);
  
      // Use Socket.IO's timeout feature on the socket instance
      return new Promise<boolean>((resolve) => {
        targetSocket.timeout(2000).emit('chat:status', {
          messageId: messageData.messageId,
          status: 'confirm_delivery',
          fromId: messageData.fromId
        },
    (error: Error | null) => {
      if (error) {
        console.log(`Delivery confirmation timeout for ${messageData.messageId}:`, error.message);
        resolve(false);
      } else {
        // Just acknowledge the emit went through, actual confirmation comes via event
        resolve(true);
      }
    });
  });
  } catch (error) {
    console.error('Error in sendStatusCheckWithTimeout:', error);
    return false;
  }
};

  // Handle private message
  socket.on('chat:private', safeHandler('chat:private', async (rawData: any, callback?: (response: { 
    success: boolean; 
    messageId?: string; 
    error?: string 
  }) => void) => {
    try {
      const data = rawData.data ? rawData.data : rawData;
      const { targetId, message } = data;

      console.log('Received chat:private data:', {
        targetId,
        fromId: userId
      });

      if (!isUserId(targetId)) throw new ChatRequestError('Invalid client or target ID');
      if (targetId === userId) throw new ChatRequestError('Cannot create chat room with self');
      // Postgres text can't hold a NUL character.
      if (typeof message !== 'string' || !message || message.length > MAX_MESSAGE_LENGTH || message.includes('\0')) {
        throw new ChatRequestError(`message must be text of 1 to ${MAX_MESSAGE_LENGTH} characters`);
      }

      const saved = await chatStore.saveDirectMessage(socket.data, userId, targetId, message);
      const messageData = toChatMessage(saved, targetId, await getProfiles([userId, targetId]));


      socket.emit('chat:status', {
        messageId: messageData.messageId,
        status: 'server_received',
        success: true
      });

      socket.emit('chat:message', messageData); //Always send the message to the sender

      sendStatusUpdate(socketId, messageData.messageId, 'sent').catch(logStatusError);

      const recipientSocketsKey = `${scope}:${CLIENT_SOCKETS_PREFIX}${targetId}`;
      const recipientSockets = await redis.smembers(recipientSocketsKey);


      if (recipientSockets.length > 0) {
        for (const recipientSocketId of recipientSockets) {
          const recipientSocket = io.sockets.sockets.get(recipientSocketId);

          if (recipientSocket) {
            recipientSocket.emit('chat:message', messageData);

              console.log(`Requesting delivery confirmation for message ${messageData.messageId} from socket ${recipientSocketId}`);
              const received = await sendStatusCheckWithTimeout(recipientSocketId, messageData) //io.timeout(2000).to(recipientSocketId).emitWithAck('chat:status', {
                //messageId: messageData.messageId,
                //status: 'confirm_delivery',
              //});
              if (received) {
                console.log(`Message ${messageData.messageId} confirmed delivered to ${recipientSocketId}`);
                sendStatusUpdate(socketId, messageData.messageId, 'delivered').catch(logStatusError);
              } else {
                console.log(`No delivery confirmation from ${recipientSocketId} for message ${messageData.messageId}`);
            }
          }
        }
      }
      //sendStatusUpdate(socketId, messageData.messageId, 'delivered');
    } catch (error) {
      console.error('Error handling private message:', describeError(error));
      socket.emit('chat:error', { message: 'Failed to send message' });
      socket.emit('chat:status', {
        status: 'server_received',
        success: false,
        error: error instanceof ChatRequestError ? error.message : 'Failed to send message'
      });
      //if (callback){
        //callback({ 
        //  success: false,
       //   error: error instanceof Error ? error.message : 'Failed to send message'
       // });
      //}
    }
  }));

  socket.on('chat:status', safeHandler('chat:status', async (
    rawData: any,
    callback?: (response: { received: boolean }) => void
  ) => {
    try {
      const data = rawData.data ? rawData.data : rawData;
      const { messageId, status, fromId } = data;

      console.log(`Status: Received status update from ${userId}:`, {
        messageId,
        status,
        fromId
      });
      // If this is a receipt confirmation request, acknowledge it
      if (status === 'delivered_confirmed' && fromId) {
        console.log('Confirming delivery for:', messageId);

          const senderSocketsKey = `${scope}:${CLIENT_SOCKETS_PREFIX}${fromId}`;
          const senderSockets = await redis.smembers(senderSocketsKey);

          console.log(`Found ${senderSockets.length} sender sockets for ${fromId}`);

            for (const senderSocketId of senderSockets) {
              const senderSocket = io.sockets.sockets.get(senderSocketId);
              console.log(`Attempting to send status update to sender socket ${senderSocketId}`);
              await sendStatusUpdate(senderSocketId, messageId, 'delivered');
            }
        } 
        //callback({ received: true });
      } catch (callbackError) {
        console.error('Error sending callback response:', callbackError);
      }
  }));


  socket.on('chat:conversations', safeHandler('chat:conversations', async(
    rawData: any
  ) => {
    const { limit, offset, requestId } = rawData.data ? rawData.data : rawData;
    try {
      const { conversations, hasMore } = await chatStore.getConversations(socket.data, userId, {
        limit: pageSize(limit),
        offset: Number.isInteger(offset) ? Math.min(Math.max(offset, 0), MAX_OFFSET) : 0
      });
      const profiles = await getProfiles([userId, ...conversations.map(({ otherUserId }) => otherUserId)]);

      socket.emit('chat:conversations_response', {
        requestId,
        success: true,
        conversations: conversations.map(({ otherUserId, lastMessage, unreadCount, isFavorite }) => ({
          roomId: roomIdOf(userId, otherUserId),
          otherUserId,
          lastMessage: toChatMessage(lastMessage, otherUserId, profiles),
          unreadCount,
          isFavorite,
          lastActivity: lastMessage.createdAt.getTime()
        })),
        hasMore
      });
    } catch (error) {
      console.error('Error fetching conversations:', describeError(error));
      socket.emit('chat:conversations_response', {
        requestId,
        success: false,
        error: 'Failed to fetch conversations'
      });
    }
  }));

  socket.on('chat:messages', safeHandler('chat:messages', async (rawData: any) => {
    const { roomId, limit, before, after, requestId } = rawData.data ? rawData.data : rawData;
    try {
      const members: string[] = typeof roomId === 'string' ? roomId.split('_') : [];
      if (members.length !== 2 || !members.every(isUserId)) throw new ChatRequestError('Invalid room or client ID');
      if (!members.includes(userId)) throw new ChatRequestError('Unauthorized access to room');
      const otherUserId = members[0] === userId ? members[1] : members[0];

      const messages = await chatStore.getDirectMessages(socket.data, userId, otherUserId, {
        limit: pageSize(limit),
        before: typeof before === 'string' && before ? before : undefined,
        after: typeof after === 'string' && after ? after : undefined
      });
      const profiles = await getProfiles([userId, otherUserId]);

      socket.emit('chat:messages_response', {
        requestId,
        success: true,
        messages: messages.map((message) => toChatMessage(message, otherUserId, profiles))
      });
    } catch (error) {
      const reason = error instanceof UnknownMessageError
        ? new ChatRequestError('Unknown message in before or after')
        : error;
      console.error('Error fetching messages:', describeError(reason));
      socket.emit('chat:messages_response', {
        requestId,
        success: false,
        error: reason instanceof ChatRequestError ? reason.message : 'Failed to fetch messages'
      });
    }
  }));


  return {
    cleanup: async () => {
      await redis.srem(STATUS_SUBSCRIBERS_KEY, socketId);
      console.log(`Remove ${socketId} from  message status subscribers list}`)
    }
  };
};