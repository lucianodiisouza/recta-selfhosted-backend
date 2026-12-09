import type { FastifyBaseLogger } from 'fastify';
import { prisma } from '../db/prisma.js';
import { hashToken } from '../../modules/oauth/oauth-crypto.js';
import type { McpScope } from '../middleware/auth.middleware.js';

/**
 * Resolves remote MCP OAuth access tokens (`rmcp_at_...`) for the auth middleware.
 *
 * One /mcp call fans out into several internal API calls with the same token, so valid tokens
 * are cached in memory for a short while (CACHE_TTL_MS, never past the token's own expiry).
 * Revoking through this process clears its cache right away; another instance would see the
 * revocation within CACHE_TTL_MS (the API runs a single instance today).
 */

export interface McpTokenContext {
  grantId: string;
  scopes: McpScope[];
  user: { firebaseUid: string; email: string };
  expiresAt: number;
}

const CACHE_TTL_MS = 30_000;
const CACHE_MAX_ENTRIES = 5_000;
/** Write the grant's lastUsedAt at most this often per grant and process. */
const LAST_USED_THROTTLE_MS = 5 * 60_000;

const cache = new Map<string, { ctx: McpTokenContext; until: number }>();
const lastUsedWrites = new Map<string, number>();

function scopesOf(scope: string): McpScope[] {
  const parts = scope.split(/\s+/);
  return parts.includes('write') ? ['read', 'write'] : ['read'];
}

/** The token's context, or null when it is unknown, expired, revoked or its grant is revoked. */
export async function resolveMcpAccessToken(
  token: string,
  log?: FastifyBaseLogger,
  now: number = Date.now()
): Promise<McpTokenContext | null> {
  const tokenHash = hashToken(token);
  const hit = cache.get(tokenHash);
  if (hit && hit.until > now) {
    touchGrant(hit.ctx.grantId, now, log);
    return hit.ctx;
  }
  cache.delete(tokenHash);

  const row = await prisma.oAuthToken.findUnique({
    where: { tokenHash },
    select: {
      kind: true,
      scope: true,
      expiresAt: true,
      revokedAt: true,
      grant: {
        select: {
          id: true,
          revokedAt: true,
          user: { select: { firebaseUid: true, email: true } },
        },
      },
    },
  });
  if (
    !row ||
    row.kind !== 'ACCESS' ||
    row.revokedAt !== null ||
    row.expiresAt.getTime() <= now ||
    row.grant.revokedAt !== null
  ) {
    return null;
  }

  const ctx: McpTokenContext = {
    grantId: row.grant.id,
    scopes: scopesOf(row.scope),
    user: row.grant.user,
    expiresAt: row.expiresAt.getTime(),
  };
  if (cache.size >= CACHE_MAX_ENTRIES) cache.clear();
  cache.set(tokenHash, { ctx, until: Math.min(now + CACHE_TTL_MS, ctx.expiresAt) });
  touchGrant(ctx.grantId, now, log);
  return ctx;
}

/** Fire-and-forget, throttled update of the connection's "last used" time. */
function touchGrant(grantId: string, now: number, log?: FastifyBaseLogger): void {
  const last = lastUsedWrites.get(grantId);
  if (last !== undefined && now - last < LAST_USED_THROTTLE_MS) return;
  if (lastUsedWrites.size >= CACHE_MAX_ENTRIES) lastUsedWrites.clear();
  lastUsedWrites.set(grantId, now);
  prisma.oAuthGrant
    .update({ where: { id: grantId }, data: { lastUsedAt: new Date(now) } })
    .catch((error: unknown) => {
      log?.warn({ message: error instanceof Error ? error.message : String(error) }, 'MCP grant lastUsedAt update failed');
    });
}

/** Drop cached tokens of a grant (call after revoking the grant or any of its tokens). */
export function invalidateMcpGrantCache(grantId: string): void {
  for (const [key, entry] of cache) {
    if (entry.ctx.grantId === grantId) cache.delete(key);
  }
}

/** Drop one cached token. */
export function invalidateMcpTokenCache(token: string): void {
  cache.delete(hashToken(token));
}

/** Tests only. */
export function clearMcpTokenCache(): void {
  cache.clear();
  lastUsedWrites.clear();
}
