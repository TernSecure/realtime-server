import type { PrismaClient } from '../generated/prisma/client';

/** The app and tenant a user belongs to. Every query here is limited to it. */
export interface ChatScope {
  appId: string;
  tenantId?: string;
}

export interface StoredMessage {
  id: string;
  body: string;
  fromId: string;
  createdAt: Date;
}

export interface StoredConversation {
  otherUserId: string;
  lastMessage: StoredMessage;
  unreadCount: number;
  isFavorite: boolean;
}

export class UnknownMessageError extends Error {}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const directKeyOf = (userA: string, userB: string): string => [userA, userB].sort().join(':');
const tenantOf = (scope: ChatScope): string => scope.tenantId ?? '';

/** Chat history in Postgres. */
export const createChatStore = (prisma: PrismaClient) => {
  /**
   * Saves a message between two users, and creates their room for the first one.
   * One statement, so it is saved completely or not at all. The room's row lock puts
   * messages sent at the same moment in order, each with its own timestamp.
   */
  const saveDirectMessage = async (
    scope: ChatScope,
    fromId: string,
    toId: string,
    body: string
  ): Promise<StoredMessage> => {
    const [saved] = await prisma.$queryRaw<{ id: string; createdAt: Date }[]>`
      WITH room AS (
        INSERT INTO chat_rooms (app_id, tenant_id, type, direct_key, created_by, last_message_at)
        VALUES (${scope.appId}, ${tenantOf(scope)}, 'direct', ${directKeyOf(fromId, toId)}, ${fromId}, clock_timestamp())
        ON CONFLICT (app_id, tenant_id, direct_key) DO UPDATE
          SET last_message_at = GREATEST(clock_timestamp(), chat_rooms.last_message_at + interval '1 millisecond')
        RETURNING id, last_message_at
      ), members AS (
        INSERT INTO chat_members (room_id, user_id, last_read_at)
        SELECT id, ${fromId}, last_message_at FROM room
        UNION ALL
        SELECT id, ${toId}, NULL FROM room
        ON CONFLICT (room_id, user_id) DO UPDATE
          SET last_read_at = GREATEST(chat_members.last_read_at, EXCLUDED.last_read_at)
        RETURNING id, user_id
      )
      INSERT INTO chat_messages (room_id, sender_member_id, body, created_at)
      SELECT room.id, members.id, ${body}, room.last_message_at
      FROM room, members
      WHERE members.user_id = ${fromId}
      RETURNING id, created_at AS "createdAt"`;
    return { id: saved.id, createdAt: saved.createdAt, body, fromId };
  };

  /**
   * Messages between two users, oldest first: the latest ones, or the ones next to
   * the message `before` or `after`.
   */
  const getDirectMessages = async (
    scope: ChatScope,
    userId: string,
    otherUserId: string,
    { limit, before, after }: { limit: number; before?: string; after?: string }
  ): Promise<StoredMessage[]> => {
    const room = await prisma.chatRoom.findUnique({
      where: {
        appId_tenantId_directKey: {
          appId: scope.appId,
          tenantId: tenantOf(scope),
          directKey: directKeyOf(userId, otherUserId)
        }
      },
      select: { id: true }
    });
    if (!room) return [];

    const positionOf = async (id: string) => {
      const message = UUID.test(id)
        ? await prisma.chatMessage.findFirst({ where: { id, roomId: room.id }, select: { id: true, createdAt: true } })
        : null;
      if (!message) throw new UnknownMessageError();
      return message;
    };
    const start = after ? await positionOf(after) : undefined;
    const end = before ? await positionOf(before) : undefined;

    const order = after ? 'asc' : 'desc';
    const messages = await prisma.chatMessage.findMany({
      where: {
        roomId: room.id,
        deletedAt: null,
        AND: [
          start ? { OR: [{ createdAt: { gt: start.createdAt } }, { createdAt: start.createdAt, id: { gt: start.id } }] } : {},
          end ? { OR: [{ createdAt: { lt: end.createdAt } }, { createdAt: end.createdAt, id: { lt: end.id } }] } : {}
        ],
        // The chat:* events have no form for system messages.
        sender: { isNot: null }
      },
      orderBy: [{ createdAt: order }, { id: order }],
      take: limit,
      select: { id: true, body: true, createdAt: true, sender: { select: { userId: true } } }
    });
    if (order === 'desc') messages.reverse();

    return messages.map(({ id, body, createdAt, sender }) => ({ id, body, createdAt, fromId: sender!.userId }));
  };

  /** A user's direct rooms, latest first. Unread: messages from others after the user's lastReadAt. */
  const getConversations = async (
    scope: ChatScope,
    userId: string,
    { limit, offset }: { limit: number; offset: number }
  ): Promise<{ conversations: StoredConversation[]; hasMore: boolean }> => {
    const rows = await prisma.$queryRaw<(StoredMessage & Omit<StoredConversation, 'lastMessage'>)[]>`
      SELECT other.user_id AS "otherUserId", me.favorite AS "isFavorite",
             last.id, last.body, last.created_at AS "createdAt", sender.user_id AS "fromId",
             (SELECT count(*)::int FROM chat_messages unread
              WHERE unread.room_id = room.id AND unread.deleted_at IS NULL
                AND unread.sender_member_id <> me.id
                AND unread.created_at > COALESCE(me.last_read_at, '-infinity')) AS "unreadCount"
      FROM chat_members me
      JOIN chat_rooms room ON room.id = me.room_id
      JOIN chat_members other ON other.room_id = room.id AND other.id <> me.id
      CROSS JOIN LATERAL (
        SELECT id, body, created_at, sender_member_id FROM chat_messages
        WHERE room_id = room.id AND deleted_at IS NULL AND sender_member_id IS NOT NULL
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      ) last
      JOIN chat_members sender ON sender.id = last.sender_member_id
      WHERE me.user_id = ${userId} AND me.left_at IS NULL
        AND room.app_id = ${scope.appId} AND room.tenant_id = ${tenantOf(scope)} AND room.type = 'direct'
      ORDER BY room.last_message_at DESC, room.id
      LIMIT ${limit + 1} OFFSET ${offset}`;

    return {
      conversations: rows.slice(0, limit).map(({ otherUserId, unreadCount, isFavorite, ...lastMessage }) => ({
        otherUserId,
        unreadCount,
        isFavorite,
        lastMessage
      })),
      hasMore: rows.length > limit
    };
  };

  return { saveDirectMessage, getDirectMessages, getConversations };
};

export type ChatStore = ReturnType<typeof createChatStore>;
