import express, { type Request, type RequestHandler, type Response } from 'express';
import { appIdOf } from '../auth/requireApp';
import { isTenantId } from '../auth/tokens';
import type { ChatService } from '../chat/chatService';
import type { ChatScope, NewRoom } from '../chat/chatStore';
import { ChatError, toChatError, type ChatErrorCode } from '../chat/errors';
import {
  optional, readBody, readChannel, readId, readIdempotencyKey, readKey, readMembers, readMetadata, readTitle, readUserId
} from '../chat/validation';

const STATUS: Record<ChatErrorCode, number> = {
  invalid_request: 400, forbidden: 403, not_found: 404, rate_limited: 429, server_error: 503
};

const invalid = (message: string) => new ChatError('invalid_request', message);

const scopeFor = (res: Response, tenantId: unknown): ChatScope => {
  if (tenantId !== undefined && !isTenantId(tenantId)) throw invalid('tenantId must be 1 to 128 letters, digits or . _ -');
  return { appId: appIdOf(res), tenantId };
};

const readNewRoom = (body: any): NewRoom => {
  const { type } = body;
  if (type !== 'direct' && type !== 'group') throw invalid('type must be direct or group');
  const members = readMembers(body.members);
  const createdBy = optional(body.createdBy, (id) => readUserId(id, 'createdBy'));
  if (createdBy && !members.some(({ userId, kind }) => userId === createdBy && kind === 'user')) {
    throw invalid('createdBy must be one of the members, and not an external one');
  }
  const metadata = optional(body.metadata, readMetadata);

  if (type === 'direct') {
    if (members.length !== 2) throw invalid('A direct room has two members');
    if ([body.key, body.title, body.channel].some((value) => value !== undefined)) {
      throw invalid('A direct room has no key, title or channel');
    }
    return { type, members, createdBy, metadata };
  }
  return {
    type, members, createdBy, metadata,
    key: optional(body.key, readKey),
    title: optional(body.title, readTitle),
    channel: optional(body.channel, readChannel)
  };
};

/** The server API for app backends. Contract: docs/chat-api.md. */
export const createChatRoutes = ({ app }: ChatService, authenticate: RequestHandler) => {
  const router = express.Router();
  const json = express.json({ limit: '64kb' });

  const handle = (name: string, run: (req: Request, res: Response) => Promise<{ status?: number; body: object }>): RequestHandler =>
    async (req, res) => {
      try {
        req.body ??= {};
        const { status = 200, body } = await run(req, res);
        res.status(status).json(body);
      } catch (error) {
        const { code, message } = toChatError(error, name);
        res.status(STATUS[code]).json({ error: message, code });
      }
    };

  router.post('/v1/rooms', authenticate, json, handle('Creating a room', async (req, res) => {
    const { created, room } = await app.createRoom(scopeFor(res, req.body.tenantId), readNewRoom(req.body));
    return { status: created ? 201 : 200, body: { room } };
  }));

  router.post('/v1/rooms/:roomId/members', authenticate, json, handle('Adding members', async (req, res) => ({
    body: await app.addMembers(scopeFor(res, req.body.tenantId), readId(req.params.roomId, 'roomId'), readMembers(req.body.members))
  })));

  router.delete('/v1/rooms/:roomId/members/:userId', authenticate, handle('Removing a member', async (req, res) => ({
    body: await app.removeMember(scopeFor(res, req.query.tenantId), readId(req.params.roomId, 'roomId'), readUserId(req.params.userId))
  })));

  router.post('/v1/rooms/:roomId/messages', authenticate, json, handle('Posting a message', async (req, res) => {
    const { tenantId, senderId, body, metadata } = req.body;
    if (senderId === undefined) throw invalid('senderId is required: a member, or null for a system message');
    const { message, created } = await app.postMessage(
      scopeFor(res, tenantId),
      readId(req.params.roomId, 'roomId'),
      senderId === null ? null : readUserId(senderId, 'senderId'),
      readBody(body),
      {
        idempotencyKey: optional(req.get('Idempotency-Key'), readIdempotencyKey),
        metadata: optional(metadata, readMetadata)
      }
    );
    return { status: created ? 201 : 200, body: { message } };
  }));

  router.patch('/v1/messages/:messageId', authenticate, json, handle('Updating a message', async (req, res) => ({
    body: await app.updateMetadata(scopeFor(res, req.body.tenantId), readId(req.params.messageId, 'messageId'), readMetadata(req.body.metadata))
  })));

  return router;
};
