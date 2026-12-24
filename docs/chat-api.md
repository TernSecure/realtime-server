# Chat API

Rooms, messages and receipts for browsers (over the socket), and a server API for app backends (over HTTP). How to sign in is in the [README](../README.md#signing-in).

Everything belongs to one app and one tenant, taken from the token or the request. A room or message that the caller can't see is `not_found`, the same as one that doesn't exist.

## Objects

IDs of rooms and messages are UUIDs. Times are ISO 8601 strings in UTC.

**Room**

| Field | Type | Notes |
| --- | --- | --- |
| `id` | string | |
| `type` | `direct` or `group` | A direct room has two members, who can't change |
| `channel` | string | `internal` unless the app's backend chose another name, such as `sms` |
| `title` | string or null | |
| `metadata` | object or null | Set by the app's backend |
| `createdBy` | string or null | User ID; null when the app's backend created the room for nobody |
| `createdAt` | time | |
| `lastMessageAt` | time or null | |
| `members` | Member[] | Includes people who left, so that their old messages can show a name |

**Member**

| Field | Type | Notes |
| --- | --- | --- |
| `userId` | string | |
| `kind` | `user` or `external` | External: someone who can't sign in, such as a phone number |
| `role` | `owner` or `member` | |
| `name`, `avatar` | string, optional | From the `profile` the app sent with the last token request |
| `externalRef` | string or null | Set by the app's backend |
| `joinedAt` | time | |
| `leftAt` | time or null | Not null: no longer a member |
| `lastReadAt`, `lastDeliveredAt` | time or null | They have read, or received, every message up to this time |

**My room**: a Room, plus what only the signed-in user sees.

| Field | Type | Notes |
| --- | --- | --- |
| `favorite` | boolean | |
| `unreadCount` | number | Messages from other people after my `lastReadAt`. System and deleted messages don't count |
| `lastMessage` | Message or null | |

**Message**

| Field | Type | Notes |
| --- | --- | --- |
| `id`, `roomId` | string | |
| `senderId` | string or null | User ID; null for a system message |
| `kind` | `text`, `file` or `system` | `file` is reserved: files can't be sent yet |
| `body` | string | Empty when the message was deleted |
| `metadata` | object or null | Set by the app's backend, for example a delivery status |
| `createdAt` | time | Unique in the room: sort by it |
| `editedAt`, `deletedAt` | time or null | |

## Browser events

Events travel in the encrypted `binary` envelope, like all others. Every request has a `requestId` (1 to 64 characters, chosen by the client) and gets one `chat:reply`:

```
{ requestId, ok: true, data }
{ requestId, ok: false, error: { code, message } }
```

`room:typing` is the exception: it has no `requestId` and no reply.

### Requests

| Event | Payload | `data` in the reply | Notes |
| --- | --- | --- | --- |
| `room:open` | `{ userId }` | `{ room: MyRoom }` | The direct room with this user, created if needed. The other person sees it from the first message |
| `room:create` | `{ userIds, title? }` | `{ room: MyRoom }` | A group. The caller becomes its owner |
| `room:list` | `{ limit?, cursor? }` | `{ rooms: MyRoom[], nextCursor }` | Latest activity first. `nextCursor` is null on the last page |
| `room:add` | `{ roomId, userIds }` | `{ room: MyRoom }` | Owner only, groups only |
| `room:remove` | `{ roomId, userId }` | `{ room: MyRoom }` | Owner only, groups only |
| `room:leave` | `{ roomId }` | `{}` | Groups only. When the owner leaves, the longest-standing user becomes owner |
| `room:favorite` | `{ roomId, favorite }` | `{}` | |
| `room:read` | `{ roomId, messageId }` | `{ unreadCount }` | I have read everything up to this message |
| `room:delivered` | `{ roomId, messageId }` | `{}` | My device has received everything up to this message |
| `room:typing` | `{ roomId, typing }` | none | |
| `message:list` | `{ roomId, limit?, before?, after? }` | `{ messages: Message[], hasMore }` | Oldest first. `before` and `after` are message IDs; without them, the latest messages |
| `message:send` | `{ roomId, body, clientMessageId? }` | `{ message }` | Sending again with the same `clientMessageId` (1 to 64 characters) returns the first message |
| `message:edit` | `{ messageId, body }` | `{ message }` | Own messages only |
| `message:delete` | `{ messageId }` | `{ message }` | Own messages only. The text is erased for good |

A new member sees the room's full history. Someone who left, or was removed, sees nothing of the room any more.

### Events from the server

They go to every connection of every member, except the one that made the request: that one gets the reply.

| Event | Payload | When |
| --- | --- | --- |
| `message:new` | `{ message }` | A new message |
| `message:updated` | `{ message }` | Edited, deleted, or its metadata changed |
| `room:updated` | `{ room: Room }` | A room is new to you, or its members changed. For a direct room, just before its first message |
| `room:removed` | `{ roomId }` | You left, or were removed |
| `room:receipt` | `{ roomId, userId, lastReadAt, lastDeliveredAt }` | A member read or received messages. Sending a message also marks the room as read for its sender, without this event |
| `room:typing` | `{ roomId, userId, typing }` | Not stored. Hide it after a few seconds without a new one |

Events are not kept for people who are offline. After a reconnect, call `room:list`, and `message:list` for the open room. The order of two events is not guaranteed: sort messages by `createdAt`, and ignore one you already have by `id`.

### Error codes

| Code | Meaning | The client should |
| --- | --- | --- |
| `invalid_request` | A field is missing or wrong; `message` says which | not retry |
| `not_found` | No such room, message or member, or no access to it | not retry |
| `forbidden` | You can see it, but may not change it | not retry |
| `rate_limited` | Over 120 requests per user and minute | wait and retry |
| `server_error` | The database or Redis is unavailable | wait and retry, with the same `clientMessageId` |

## Server API

For app backends only, with `Authorization: Bearer <app secret>`. Send `tenantId` when the room belongs to a tenant; a wrong or missing one is `not_found`.

| Request | Body | Answer |
| --- | --- | --- |
| `POST /v1/rooms` | `{ tenantId?, type, members, channel?, title?, key?, metadata?, createdBy? }` | 201 `{ room }`, or 200 when it already exists |
| `POST /v1/rooms/:roomId/members` | `{ tenantId?, members }` | 200 `{ room }` |
| `DELETE /v1/rooms/:roomId/members/:userId?tenantId=` | none | 200 `{ room }` |
| `POST /v1/rooms/:roomId/messages` | `{ tenantId?, senderId, body, metadata? }` | 201 `{ message }`, or 200 when it was already posted |
| `PATCH /v1/messages/:messageId` | `{ tenantId?, metadata }` | 200 `{ message }` |

- **`members`** is a list of `{ userId, kind?, externalRef? }`. An external member needs a `userId` too, chosen by the app.
- **Direct room:** `members` has exactly two entries. `key`, `title` and `channel` are not allowed. The same two people always get the same room.
- **`key`** (groups only, up to 200 characters): the app's own unique name for the room in its tenant. Creating a room with a key that exists returns that room unchanged. The answer to the server API includes `key`; browsers don't see it.
- **`createdBy`** must be one of the members, and becomes the owner of a group. Without it, a group has no owner and only the app's backend can change its members.
- **Adding a current member** again changes only their `externalRef`, if it is sent.
- **`senderId`** is a current member, or `null` for a system message. It is required, so that a system message is never sent by mistake.
- **`Idempotency-Key`** header on a message (1 to 200 characters): posting again with the same key in the same room returns the first message, even if the body differs. Always send one when the request may be repeated.
- **`PATCH` metadata** is merged: the fields you send replace the old ones, the others stay.

Errors are `{ error, code }`, with the codes above:

| Status | Code |
| --- | --- |
| 400 | `invalid_request` |
| 401 | `invalid_secret`: wrong or revoked secret, or a disabled app |
| 404 | `not_found` |
| 429 | `rate_limited`: over 600 calls per app and minute |
| 503 | `server_error`: the database or Redis is unavailable. Safe to retry with an `Idempotency-Key` |

## Limits

| What | Limit |
| --- | --- |
| Message body | 1 to 8,000 characters |
| Title | 1 to 200 characters |
| Current members of a group | 100 |
| `metadata` | An object, up to 8 KB as JSON |
| `channel` | 1 to 50 letters, digits, `_` or `-` |
| `externalRef` | 1 to 200 characters |
| `limit` for messages and rooms | 1 to 100, 50 by default |
