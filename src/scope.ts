/**
 * Prefix of every Redis key and room that belongs to an app, or to one tenant of it.
 * The IDs cannot contain ":" (see auth/tokens.ts), so two scopes never overlap.
 */
export const scopeOf = ({ appId, tenantId }: { appId: string; tenantId?: string }): string =>
  tenantId ? `app:${appId}:tenant:${tenantId}` : `app:${appId}`;
