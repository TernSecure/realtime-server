import { isUserId } from '../auth/tokens';
import { ChatError } from './errors';
import type { NewMember } from './chatStore';

export const MAX_GROUP_MEMBERS = 100;
const MAX_BODY_LENGTH = 8000;
const MAX_METADATA_LENGTH = 8192;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// NUL and half characters, which Postgres can't store in JSON.
const UNSTORABLE_JSON = /(?<!\\)(?:\\\\)*\\u(?:0000|d[89a-f][0-9a-f]{2})/i;

const invalid = (message: string) => new ChatError('invalid_request', message);

const isText = (value: unknown, maxLength: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= maxLength && !value.includes('\0');

const text = (value: unknown, name: string, maxLength: number): string => {
  if (!isText(value, maxLength)) throw invalid(`${name} must be text of 1 to ${maxLength} characters`);
  return value;
};

/** Leaves out a value that was not sent, and checks one that was. */
export const optional = <T>(value: unknown, read: (value: unknown) => T): T | undefined =>
  value === undefined || value === null ? undefined : read(value);

/** An ID that can't exist is reported like one that doesn't. */
export const readId = (value: unknown, name: string): string => {
  if (typeof value !== 'string') throw invalid(`${name} is required`);
  if (!UUID.test(value)) throw new ChatError('not_found', `${name} not found`);
  return value;
};

export const readUserId = (value: unknown, name = 'userId'): string => {
  if (!isUserId(value)) throw invalid(`${name} must be 1 to 128 letters, digits or . _ @ | -`);
  return value;
};

export const readUserIds = (value: unknown): string[] => {
  if (!Array.isArray(value) || !value.length || value.length > MAX_GROUP_MEMBERS) {
    throw invalid(`userIds must be a list of 1 to ${MAX_GROUP_MEMBERS} user IDs`);
  }
  return [...new Set(value.map((id) => readUserId(id, 'Each of userIds')))];
};

export const readMembers = (value: unknown): NewMember[] => {
  if (!Array.isArray(value) || !value.length || value.length > MAX_GROUP_MEMBERS) {
    throw invalid(`members must be a list of 1 to ${MAX_GROUP_MEMBERS} members`);
  }
  const members = value.map((member): NewMember => {
    const kind = member?.kind ?? 'user';
    if (kind !== 'user' && kind !== 'external') throw invalid('kind must be user or external');
    return {
      userId: readUserId(member?.userId, 'userId of each member'),
      kind,
      externalRef: optional(member?.externalRef, (ref) => text(ref, 'externalRef', 200))
    };
  });
  if (new Set(members.map(({ userId }) => userId)).size !== members.length) throw invalid('members has a userId twice');
  return members;
};

export const readBody = (value: unknown): string => text(value, 'body', MAX_BODY_LENGTH);
export const readTitle = (value: unknown): string => text(value, 'title', 200);
export const readKey = (value: unknown): string => text(value, 'key', 200);
export const readIdempotencyKey = (value: unknown): string => text(value, 'Idempotency-Key', 200);
export const readClientMessageId = (value: unknown): string => text(value, 'clientMessageId', 64);

export const readChannel = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,50}$/.test(value)) {
    throw invalid('channel must be 1 to 50 letters, digits, _ or -');
  }
  return value;
};

export const readMetadata = (value: unknown): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid('metadata must be an object');
  const json = JSON.stringify(value);
  if (json.length > MAX_METADATA_LENGTH) throw invalid(`metadata must be at most ${MAX_METADATA_LENGTH} characters of JSON`);
  if (UNSTORABLE_JSON.test(json)) throw invalid('metadata has characters that can\'t be stored');
  return value as Record<string, unknown>;
};

export const readBoolean = (value: unknown, name: string): boolean => {
  if (typeof value !== 'boolean') throw invalid(`${name} must be true or false`);
  return value;
};

export const readLimit = (value: unknown): number => {
  if (value === undefined || value === null) return 50;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 100) throw invalid('limit must be 1 to 100');
  return value as number;
};

/** The cursor is the activity time and ID of the last room of a page. Clients don't read it. */
export const readCursor = (value: unknown): { activity: Date; id: string } => {
  const [, time, id] = (typeof value === 'string' && /^(\d{1,15})_(.{36})$/.exec(value)) || [];
  if (!time || !UUID.test(id)) throw invalid('cursor is not one that room:list returned');
  return { activity: new Date(Number(time)), id };
};
export const writeCursor = ({ activity, id }: { activity: Date; id: string }): string => `${activity.getTime()}_${id}`;
