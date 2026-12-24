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

/**
 * events server sends to client
*/
export interface ServerToClientEvents {
  'presence:enter': (data: { clientId: string; status: string }) => void;
  'presence:update': (data: { clientId: string; status: string }) => void;
  'presence:sync': (data: { [clientId: string]: { status: string; lastSeen: Date } }) => void;
  'presence:leave': (data: { clientId: string }) => void;

  // Payloads: docs/chat-api.md
  'chat:reply': (data: object) => void;
  'message:new': (data: object) => void;
  'message:updated': (data: object) => void;
  'room:updated': (data: object) => void;
  'room:removed': (data: object) => void;
  'room:receipt': (data: object) => void;
  'room:typing': (data: object) => void;

  'session': (data: { serverPublicKey: string }) => void;
  'encryption:ready': () => void;
  'encrypted': (data: { event: string; data: string }) => void;

  'binary': (data: ArrayBuffer, isEncrypted: boolean) => void;
}


/**
 * events client sends to server
 */
export interface ClientToServerEvents {
  // Payloads: docs/chat-api.md
  'room:open': (data: object) => void;
  'room:create': (data: object) => void;
  'room:list': (data: object) => void;
  'room:add': (data: object) => void;
  'room:remove': (data: object) => void;
  'room:leave': (data: object) => void;
  'room:favorite': (data: object) => void;
  'room:read': (data: object) => void;
  'room:delivered': (data: object) => void;
  'room:typing': (data: object) => void;
  'message:list': (data: object) => void;
  'message:send': (data: object) => void;
  'message:edit': (data: object) => void;
  'message:delete': (data: object) => void;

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
export const CLIENT_ADDITIONAL_DATA_PREFIX = 'client:data:';
