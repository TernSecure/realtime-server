import type { Prisma, PrismaClient } from '../generated/prisma/client';
import { ChatError, notFound } from './errors';
import { MAX_GROUP_MEMBERS } from './validation';

/** The app and tenant of the caller. Every query here is limited to it. */
export interface ChatScope {
  appId: string;
  tenantId?: string;
}

export interface NewMember {
  userId: string;
  kind: 'user' | 'external';
  externalRef?: string;
}

export interface NewRoom {
  type: 'direct' | 'group';
  members: NewMember[];
  createdBy?: string;
  channel?: string;
  title?: string;
  key?: string;
  metadata?: Record<string, unknown>;
}

export interface MessageRow {
  id: string;
  roomId: string;
  senderId: string | null;
  kind: 'text' | 'file' | 'system';
  body: string;
  metadata: unknown;
  createdAt: Date;
  editedAt: Date | null;
  deletedAt: Date | null;
}

/** What only one member sees of a room. */
export interface RoomState {
  roomId: string;
  activity: Date;
  favorite: boolean;
  unreadCount: number;
  lastMessage: MessageRow | null;
}

type Tx = Prisma.TransactionClient;

const roomFields = {
  id: true, type: true, channel: true, title: true, key: true, metadata: true,
  createdBy: true, createdAt: true, lastMessageAt: true,
  members: {
    select: {
      userId: true, kind: true, role: true, externalRef: true,
      joinedAt: true, leftAt: true, lastReadAt: true, lastDeliveredAt: true
    },
    orderBy: [{ joinedAt: 'asc' }, { userId: 'asc' }]
  }
} satisfies Prisma.ChatRoomSelect;

export type RoomRow = Prisma.ChatRoomGetPayload<{ select: typeof roomFields }>;

const messageFields = {
  id: true, roomId: true, kind: true, body: true, metadata: true,
  createdAt: true, editedAt: true, deletedAt: true, sender: { select: { userId: true } }
} satisfies Prisma.ChatMessageSelect;

const toMessageRow = (
  { sender, ...message }: Prisma.ChatMessageGetPayload<{ select: typeof messageFields }>
): MessageRow => ({ ...message, senderId: sender?.userId ?? null });

const roomIn = ({ appId, tenantId }: ChatScope) => ({ appId, tenantId: tenantId ?? '' });
// ":" is in no user ID.
const directKeyOf = (members: NewMember[]): string => members.map(({ userId }) => userId).sort().join(':');

/** Rooms, members and messages in Postgres. Knows who may see what; does not send events. */
export const createChatStore = (prisma: PrismaClient) => {
  /** Throws unless the user is a member of the room now. */
  const requireMember = async (scope: ChatScope, roomId: string, userId: string) => {
    const member = await prisma.chatMember.findFirst({
      where: { roomId, userId, leftAt: null, room: roomIn(scope) },
      select: { id: true, room: { select: { type: true } } }
    });
    if (!member) throw notFound('Room');
    return member;
  };

  const getRooms = async (scope: ChatScope, roomIds: string[]): Promise<RoomRow[]> => {
    const rooms = await prisma.chatRoom.findMany({ where: { id: { in: roomIds }, ...roomIn(scope) }, select: roomFields });
    const byId = new Map(rooms.map((room) => [room.id, room]));
    return roomIds.flatMap((id) => byId.get(id) ?? []);
  };

  const getRoom = async (scope: ChatScope, roomId: string): Promise<RoomRow> => {
    const [room] = await getRooms(scope, [roomId]);
    if (!room) throw notFound('Room');
    return room;
  };

  const addMembers = async (tx: Tx, roomId: string, members: NewMember[], ownerId?: string): Promise<void> => {
    // Someone who comes back starts again: the messages in between are not unread.
    await tx.$executeRaw`
      INSERT INTO chat_members (room_id, user_id, kind, external_ref, role, last_read_at)
      SELECT ${roomId}::uuid, new.user_id, new.kind::chat_member_kind, new.external_ref,
             (CASE WHEN new.user_id = ${ownerId ?? null}::text THEN 'owner' ELSE 'member' END)::chat_member_role, now()
      FROM unnest(${members.map((m) => m.userId)}::text[], ${members.map((m) => m.kind)}::text[],
                  ${members.map((m) => m.externalRef ?? null)}::text[]) AS new(user_id, kind, external_ref)
      ON CONFLICT (room_id, user_id) DO UPDATE SET
        external_ref = COALESCE(EXCLUDED.external_ref, chat_members.external_ref),
        joined_at = CASE WHEN chat_members.left_at IS NULL THEN chat_members.joined_at ELSE now() END,
        last_read_at = CASE WHEN chat_members.left_at IS NULL THEN chat_members.last_read_at ELSE now() END,
        left_at = NULL`;
    if (await tx.chatMember.count({ where: { roomId, leftAt: null } }) > MAX_GROUP_MEMBERS) {
      throw new ChatError('invalid_request', `A group has at most ${MAX_GROUP_MEMBERS} members`);
    }
  };

  /** Creates a room, or finds the one with the same two people or the same key. */
  const createRoom = (scope: ChatScope, room: NewRoom): Promise<{ roomId: string; created: boolean }> => {
    const directKey = room.type === 'direct' ? directKeyOf(room.members) : null;
    return prisma.$transaction(async (tx) => {
      const { appId, tenantId } = roomIn(scope);
      const [created] = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO chat_rooms (app_id, tenant_id, type, direct_key, key, channel, title, metadata, created_by)
        VALUES (${appId}, ${tenantId}, ${room.type}::chat_room_type, ${directKey}, ${room.key ?? null},
                ${room.channel ?? 'internal'}, ${room.title ?? null},
                ${room.metadata ? JSON.stringify(room.metadata) : null}::jsonb, ${room.createdBy ?? null})
        ON CONFLICT DO NOTHING
        RETURNING id`;
      if (created) {
        await addMembers(tx, created.id, room.members, room.type === 'group' ? room.createdBy : undefined);
        return { roomId: created.id, created: true };
      }
      const existing = await tx.chatRoom.findFirstOrThrow({
        where: { appId, tenantId, ...(directKey ? { directKey } : { key: room.key }) },
        select: { id: true }
      });
      return { roomId: existing.id, created: false };
    });
  };

  /**
   * Runs a change of a group's members. The lock makes changes of one group wait for
   * each other. `actorId` is the user who asks, or undefined for the app's backend.
   */
  const changeGroup = (
    scope: ChatScope,
    roomId: string,
    actorId: string | undefined,
    ownerOnly: boolean,
    change: (tx: Tx) => Promise<void>
  ): Promise<void> =>
    prisma.$transaction(async (tx) => {
      const { appId, tenantId } = roomIn(scope);
      const [room] = await tx.$queryRaw<{ type: string }[]>`
        SELECT type::text FROM chat_rooms
        WHERE id = ${roomId}::uuid AND app_id = ${appId} AND tenant_id = ${tenantId}
        FOR NO KEY UPDATE`;
      if (!room) throw notFound('Room');
      if (actorId !== undefined) {
        const actor = await tx.chatMember.findFirst({ where: { roomId, userId: actorId, leftAt: null }, select: { role: true } });
        if (!actor) throw notFound('Room');
        if (room.type === 'group' && ownerOnly && actor.role !== 'owner') {
          throw new ChatError('forbidden', 'Only the owner can change the members');
        }
      }
      if (room.type !== 'group') throw new ChatError('invalid_request', 'The members of a direct room can\'t change');
      await change(tx);
    });

  const addToGroup = (scope: ChatScope, roomId: string, members: NewMember[], actorId?: string): Promise<void> =>
    changeGroup(scope, roomId, actorId, true, (tx) => addMembers(tx, roomId, members));

  const removeFromGroup = (scope: ChatScope, roomId: string, userId: string, actorId?: string): Promise<void> =>
    changeGroup(scope, roomId, actorId, actorId !== userId, async (tx) => {
      const member = await tx.chatMember.findFirst({ where: { roomId, userId, leftAt: null }, select: { id: true, role: true } });
      if (!member) throw notFound('Member');
      await tx.chatMember.update({ where: { id: member.id }, data: { leftAt: new Date(), role: 'member' } });
      if (member.role !== 'owner') return;

      const next = await tx.chatMember.findFirst({
        where: { roomId, leftAt: null, kind: 'user' },
        orderBy: [{ joinedAt: 'asc' }, { userId: 'asc' }],
        select: { id: true }
      });
      if (next) await tx.chatMember.update({ where: { id: next.id }, data: { role: 'owner' } });
    });

  /** Rooms as one user sees them, latest activity first; or only the room `roomId`. */
  const getRoomStates = async (
    scope: ChatScope,
    userId: string,
    { roomId, cursor, limit = 1 }: { roomId?: string; cursor?: { activity: Date; id: string }; limit?: number }
  ): Promise<RoomState[]> => {
    const { appId, tenantId } = roomIn(scope);
    type Row = Omit<RoomState, 'lastMessage'> & { [Key in keyof MessageRow as `m_${Key}`]: MessageRow[Key] | null };
    const rows = await prisma.$queryRaw<Row[]>`
      SELECT room.id AS "roomId", COALESCE(room.last_message_at, room.created_at) AS activity, me.favorite,
             (SELECT count(*)::int FROM chat_messages unread
              WHERE unread.room_id = room.id AND unread.deleted_at IS NULL
                AND unread.sender_member_id <> me.id
                AND unread.created_at > COALESCE(me.last_read_at, '-infinity')) AS "unreadCount",
             last.id AS "m_id", last.room_id AS "m_roomId", sender.user_id AS "m_senderId", last.kind::text AS "m_kind",
             last.body AS "m_body", last.metadata AS "m_metadata", last.created_at AS "m_createdAt",
             last.edited_at AS "m_editedAt", last.deleted_at AS "m_deletedAt"
      FROM chat_members me
      JOIN chat_rooms room ON room.id = me.room_id
      LEFT JOIN LATERAL (
        SELECT * FROM chat_messages WHERE room_id = room.id ORDER BY created_at DESC, id DESC LIMIT 1
      ) last ON true
      LEFT JOIN chat_members sender ON sender.id = last.sender_member_id
      WHERE me.user_id = ${userId} AND me.left_at IS NULL
        AND room.app_id = ${appId} AND room.tenant_id = ${tenantId}
        AND (${roomId ?? null}::uuid IS NULL OR room.id = ${roomId ?? null}::uuid)
        -- An empty direct room is listed only for the person who opened it.
        AND (${roomId ?? null}::uuid IS NOT NULL OR room.type <> 'direct' OR room.last_message_at IS NOT NULL
             OR room.created_by = ${userId})
        AND (${cursor?.id ?? null}::uuid IS NULL
             OR (COALESCE(room.last_message_at, room.created_at), room.id)
                < (${cursor?.activity ?? null}::timestamptz, ${cursor?.id ?? null}::uuid))
      ORDER BY activity DESC, room.id DESC
      LIMIT ${limit}`;

    return rows.map((row) => ({
      roomId: row.roomId,
      activity: row.activity,
      favorite: row.favorite,
      unreadCount: row.unreadCount,
      lastMessage: row.m_id === null ? null : {
        id: row.m_id, roomId: row.m_roomId!, senderId: row.m_senderId, kind: row.m_kind!, body: row.m_body!,
        metadata: row.m_metadata, createdAt: row.m_createdAt!, editedAt: row.m_editedAt, deletedAt: row.m_deletedAt
      }
    }));
  };

  /** The users who get the room's events. External members can't connect. */
  const getRecipients = async (roomId: string): Promise<string[]> => {
    const members = await prisma.chatMember.findMany({
      where: { roomId, leftAt: null, kind: 'user' },
      select: { userId: true }
    });
    return members.map(({ userId }) => userId);
  };

  /** Messages next to `before` or `after`, or the latest ones; oldest first. */
  const listMessages = async (
    scope: ChatScope,
    userId: string,
    roomId: string,
    { limit, before, after }: { limit: number; before?: string; after?: string }
  ): Promise<{ messages: MessageRow[]; hasMore: boolean }> => {
    await requireMember(scope, roomId, userId);

    const positionOf = async (id: string) => {
      const message = await prisma.chatMessage.findFirst({ where: { id, roomId }, select: { id: true, createdAt: true } });
      if (!message) throw notFound('Message');
      return message;
    };
    const start = after ? await positionOf(after) : undefined;
    const end = before ? await positionOf(before) : undefined;

    const order = after ? 'asc' : 'desc';
    const messages = await prisma.chatMessage.findMany({
      where: {
        roomId,
        AND: [
          start ? { OR: [{ createdAt: { gt: start.createdAt } }, { createdAt: start.createdAt, id: { gt: start.id } }] } : {},
          end ? { OR: [{ createdAt: { lt: end.createdAt } }, { createdAt: end.createdAt, id: { lt: end.id } }] } : {}
        ]
      },
      orderBy: [{ createdAt: order }, { id: order }],
      take: limit + 1,
      select: messageFields
    });
    const hasMore = messages.length > limit;
    const page = messages.slice(0, limit).map(toMessageRow);
    return { messages: order === 'desc' ? page.reverse() : page, hasMore };
  };

  const findByIdempotencyKey = async (scope: ChatScope, roomId: string, senderId: string | null, idempotencyKey: string) => {
    const message = await prisma.chatMessage.findFirst({
      where: {
        roomId,
        idempotencyKey,
        room: { ...roomIn(scope), ...(senderId && { members: { some: { userId: senderId, leftAt: null } } }) }
      },
      select: messageFields
    });
    return message && toMessageRow(message);
  };

  /**
   * Saves a message of a member, or of the system when `senderId` is null. One statement,
   * so it is saved completely or not at all. The room's row lock puts messages sent at the
   * same moment in order, each with its own timestamp. `isFirst`: the first in a direct room.
   */
  const saveMessage = async (
    scope: ChatScope,
    roomId: string,
    senderId: string | null,
    body: string,
    { idempotencyKey, metadata }: { idempotencyKey?: string; metadata?: Record<string, unknown> } = {}
  ): Promise<{ message: MessageRow; created: boolean; isFirst: boolean }> => {
    const findExisting = async () =>
      idempotencyKey ? findByIdempotencyKey(scope, roomId, senderId, idempotencyKey) : null;

    const existing = await findExisting();
    if (existing) return { message: existing, created: false, isFirst: false };

    const { appId, tenantId } = roomIn(scope);
    const [saved] = await prisma.$queryRaw<(MessageRow & { isFirst: boolean })[]>`
      WITH target AS (
        SELECT room.id, member.id AS sender_id, room.type = 'direct' AND room.last_message_at IS NULL AS is_first
        FROM chat_rooms room
        LEFT JOIN chat_members member
          ON member.room_id = room.id AND member.user_id = ${senderId}::text AND member.left_at IS NULL
        WHERE room.id = ${roomId}::uuid AND room.app_id = ${appId} AND room.tenant_id = ${tenantId}
          AND (${senderId}::text IS NULL OR member.id IS NOT NULL)
      ), room AS (
        UPDATE chat_rooms
        SET last_message_at = GREATEST(clock_timestamp(), chat_rooms.last_message_at + interval '1 millisecond')
        FROM target WHERE chat_rooms.id = target.id
        RETURNING chat_rooms.id, chat_rooms.last_message_at
      ), read AS (
        UPDATE chat_members
        SET last_read_at = GREATEST(last_read_at, room.last_message_at),
            last_delivered_at = GREATEST(last_delivered_at, room.last_message_at)
        FROM target, room WHERE chat_members.id = target.sender_id
      )
      INSERT INTO chat_messages (room_id, sender_member_id, kind, body, metadata, idempotency_key, created_at)
      SELECT room.id, target.sender_id,
             (CASE WHEN target.sender_id IS NULL THEN 'system' ELSE 'text' END)::chat_message_kind,
             ${body}, ${metadata ? JSON.stringify(metadata) : null}::jsonb, ${idempotencyKey ?? null}, room.last_message_at
      FROM room, target
      ON CONFLICT (room_id, idempotency_key) DO NOTHING
      RETURNING id, room_id AS "roomId", ${senderId}::text AS "senderId", kind::text, body, metadata,
                created_at AS "createdAt", edited_at AS "editedAt", deleted_at AS "deletedAt",
                (SELECT is_first FROM target) AS "isFirst"`;
    if (saved) {
      const { isFirst, ...message } = saved;
      return { message, created: true, isFirst };
    }

    // The same request was saved a moment ago by another connection.
    const repeated = await findExisting();
    if (repeated) return { message: repeated, created: false, isFirst: false };
    throw notFound('Room');
  };

  /** Throws unless the user can see the message and wrote it. */
  const requireOwnMessage = async (scope: ChatScope, userId: string, messageId: string): Promise<MessageRow> => {
    const message = await prisma.chatMessage.findFirst({
      where: { id: messageId, room: { ...roomIn(scope), members: { some: { userId, leftAt: null } } } },
      select: messageFields
    });
    if (!message) throw notFound('Message');
    if (message.sender?.userId !== userId) throw new ChatError('forbidden', 'Only the sender can change a message');
    return toMessageRow(message);
  };

  const getMessage = async (id: string): Promise<MessageRow> =>
    toMessageRow(await prisma.chatMessage.findUniqueOrThrow({ where: { id }, select: messageFields }));

  const editMessage = async (scope: ChatScope, userId: string, messageId: string, body: string): Promise<MessageRow> => {
    await requireOwnMessage(scope, userId, messageId);
    const { count } = await prisma.chatMessage.updateMany({
      where: { id: messageId, deletedAt: null, kind: 'text' },
      data: { body, editedAt: new Date() }
    });
    if (!count) throw notFound('Message');
    return getMessage(messageId);
  };

  /** Erases the text, metadata and attachments. The empty message stays, so that clients can show it was deleted. */
  const deleteMessage = async (
    scope: ChatScope,
    userId: string,
    messageId: string
  ): Promise<{ message: MessageRow; changed: boolean }> => {
    const message = await requireOwnMessage(scope, userId, messageId);
    if (message.deletedAt) return { message, changed: false };
    await prisma.$transaction([
      prisma.$executeRaw`
        UPDATE chat_messages SET body = '', metadata = NULL, deleted_at = now()
        WHERE id = ${messageId}::uuid AND deleted_at IS NULL`,
      prisma.chatAttachment.deleteMany({ where: { messageId } })
    ]);
    return { message: await getMessage(messageId), changed: true };
  };

  /** Called for the app's backend. The fields of `metadata` replace those with the same name. */
  const mergeMetadata = async (scope: ChatScope, messageId: string, metadata: Record<string, unknown>): Promise<MessageRow> => {
    const { appId, tenantId } = roomIn(scope);
    const count = await prisma.$executeRaw`
      UPDATE chat_messages message
      SET metadata = COALESCE(message.metadata, '{}'::jsonb) || ${JSON.stringify(metadata)}::jsonb
      FROM chat_rooms room
      WHERE message.id = ${messageId}::uuid AND message.deleted_at IS NULL
        AND room.id = message.room_id AND room.app_id = ${appId} AND room.tenant_id = ${tenantId}`;
    if (!count) throw notFound('Message');
    return getMessage(messageId);
  };

  /** Moves "read" or "delivered" forward to a message, never back. Read messages are delivered too. */
  const markUpTo = async (
    scope: ChatScope,
    userId: string,
    roomId: string,
    messageId: string,
    { read }: { read: boolean }
  ): Promise<{ lastReadAt: Date | null; lastDeliveredAt: Date | null; changed: boolean }> => {
    const member = await requireMember(scope, roomId, userId);
    const message = await prisma.chatMessage.findFirst({ where: { id: messageId, roomId }, select: { createdAt: true } });
    if (!message) throw notFound('Message');

    const { createdAt } = message;
    const move = async (field: 'lastReadAt' | 'lastDeliveredAt') =>
      (await prisma.chatMember.updateMany({
        where: { id: member.id, OR: [{ [field]: null }, { [field]: { lt: createdAt } }] },
        data: { [field]: createdAt }
      })).count > 0;
    const delivered = await move('lastDeliveredAt');
    const changed = (read && await move('lastReadAt')) || delivered;

    const state = await prisma.chatMember.findUniqueOrThrow({
      where: { id: member.id },
      select: { lastReadAt: true, lastDeliveredAt: true }
    });
    return { ...state, changed };
  };

  const setFavorite = async (scope: ChatScope, userId: string, roomId: string, favorite: boolean): Promise<void> => {
    const { id } = await requireMember(scope, roomId, userId);
    await prisma.chatMember.update({ where: { id }, data: { favorite } });
  };

  return {
    requireMember, getRooms, getRoom, createRoom, addToGroup, removeFromGroup, getRoomStates, getRecipients,
    listMessages, saveMessage, editMessage, deleteMessage, mergeMetadata, markUpTo, setFavorite
  };
};

export type ChatStore = ReturnType<typeof createChatStore>;
