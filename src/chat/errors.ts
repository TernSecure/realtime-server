export type ChatErrorCode = 'invalid_request' | 'not_found' | 'forbidden' | 'rate_limited' | 'server_error';

/** An error whose message the caller may see. Others can contain database details. */
export class ChatError extends Error {
  constructor(readonly code: ChatErrorCode, message: string) {
    super(message);
  }
}

export const notFound = (what: string) => new ChatError('not_found', `${what} not found`);

/** What the caller gets. Unexpected errors are logged by code or name only. */
export const toChatError = (error: unknown, where: string): ChatError => {
  if (error instanceof ChatError) return error;
  console.error(`${where} failed:`, (error as { code?: string })?.code ?? (error as Error)?.name ?? 'unknown');
  return new ChatError('server_error', 'Service unavailable');
};
