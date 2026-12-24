import { Socket } from 'socket.io';

/** A user's name and avatar, as the app sent them with POST /v1/tokens. */
export interface ClientMetaData {
  uid: string
  name?: string;
  avatar?: string;
}

export interface SocketData {
  appId: string;
  tenantId?: string;
  userId: string;
  socketId: string;
  /** The client's half of the message encryption, base64. */
  clientPublicKey: string;
}

export interface Presence {
  status: string;
  customMessage: string;
  lastUpdated: string;
  socketId: string;
  lastHeartbeat?: number;
}

export interface RoomMember {
  name?: string;
  members: string[];
  createdBy?: string;
  createdAt?: Date;
}

export interface Notification {
  id: string;
  type: string;
  message: string;
  data: Record<string, any>;
  createdAt: string;
}

export interface PresenceUpdate {
  clientId: string;
  presence: Presence;
}

export interface GroupChatDetails {
  roomId: string;
  name: string;
  members: string[];
}

export interface Message {
  roomId: string;
  message: string;
  senderId: string;
  timestamp: Date;
}

export interface ChatMessage {
  messageId: string;
  roomId: string;
  message: string;
  fromId: string;
  toId?: string;
  timestamp: string;
  metaData?: ClientMetaData;
  toData?: ClientMetaData;
}


/**
 * events server sends to client
*/
export interface ServerToClientEvents {
  'presence:enter': (data: { clientId: string; status: string }) => void;
  'presence:update': (data: { clientId: string; status: string }) => void;
  'presence:sync': (data: { [clientId: string]: { status: string; lastSeen: Date } }) => void;
  'presence:leave': (data: { clientId: string }) => void;

  'chat:message': (message: ChatMessage) => void;
  'chat:error': (error: { message: string }) => void;
  //'chat:delivered': (data: { messageId: string }) => void;
  'chat:typing': (data: { fromId: string; isTyping: boolean }) => void;
  'chat:status': (data: { messageId: string; status: string }) => void
  //'chat:confirm_receipt': (data: { messageId: string }, callback: (response: { received: boolean }) => void) => void;
  // 'chat:messages_response': (data: { success: boolean; messages?: ChatMessage[]; error?: string; requestId?: string }) => void;
  // 'chat:conversations_response': (data: { success: boolean; conversations?: any[]; hasMore?: boolean; error?: string; requestId?: string }) => void;

  'session': (data: { serverPublicKey: string }) => void;
  'encryption:ready': () => void;
  'encrypted': (data: { event: string; data: string }) => void;

  'binary': (data: ArrayBuffer, isEncrypted: boolean) => void;
}


/**
 * events client sends to server
 */
export interface ClientToServerEvents {
  'chat:private': (data: { targetId: string; message: string }) => void;
  'chat:typing': (data: { targetId: string; isTyping: boolean }) => void;
  'chat:status': (data: { messageId: string; status: string }, callback?: (response: { received: boolean }) => void) => void;
  'chat:subscribe_status': () => void;
  'chat:unsubscribe_status': () => void;
  'chat:messages': (options: { roomId: string; limit?: number; before?: string; after?: string }, callback?: (response: { success: boolean; messages?: ChatMessage[]; error?: string }) => void) => void;
  'chat:conversations': (options: { limit?: number; offset?: number }, callback?: (response: { success: boolean; conversations?: any[]; hasMore?: boolean; error?: string }) => void) => void;
  //'chat:messages_response': (data: { success: boolean; messages?: ChatMessage[]; error?: string; requestId?: string }) => void;
  //'chat:conversations_response': (data: { success: boolean; conversations?: any[]; hasMore?: boolean; error

  'presence:update': (status: string) => void;

  'client:publicKey': (publicKey: string) => void;
  'encrypted': (data: { event: string; data: string }) => void;

  'binary': (data: ArrayBuffer, isEncrypted: boolean) => void;
}

export interface InterServerEvents {
  // Define events between servers (if any)
  ping: () => void;
}

export type TypedSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;

export const SOCKET_MAP_PREFIX = 'socket:map:';
export const CLIENT_SOCKETS_PREFIX = 'client:sockets:';
export const CLIENTS_KEY = 'clients';
export const OFFLINE_MESSAGES_PREFIX = 'offline:messages:';
export const CHAT_ROOMS_PREFIX = 'chat:rooms:';
export const CLIENT_ADDITIONAL_DATA_PREFIX = 'client:data:';
export const MESSAGES_PREFIX = 'messages:';
export const MESSAGE_ID_PREFIX = 'message:id:';
export const ROOM_MESSAGES_PREFIX = 'room:messages:';