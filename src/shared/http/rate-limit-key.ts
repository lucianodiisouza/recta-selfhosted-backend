import { createHash } from 'node:crypto';

/**
 * Rate limit bucket for a request. It runs at onRequest, before authentication, so the token is
 * only decoded, never verified: a forged token still fails auth right after, it just cannot hide
 * inside someone else's bucket. Firebase ID tokens carry the uid in `user_id` (and `sub`); the
 * local-mode JWT carries it in `sub`.
 *
 * Without a readable token the request falls back to its IP (Fastify's request.ip, which with
 * trustProxy is the leftmost X-Forwarded-For entry). Railway's documentation disagrees with
 * itself on whether its edge strips client-supplied X-Forwarded-For / X-Real-IP, and the
 * rightmost entry may be a CDN node shared by many clients, so the IP rule is left as is rather
 * than risk putting every user in one bucket. Only unauthenticated routes depend on it.
 */
export function rateLimitKey(authorization: string | undefined, ip: string): string {
  const mcp = mcpTokenBucket(authorization);
  if (mcp) return mcp;
  const uid = unverifiedTokenSubject(authorization);
  return uid ? `uid:${uid}` : `ip:${ip}`;
}

/** Rate limit buckets of remote MCP connections start with this (they get MCP_RATE_LIMIT_MAX). */
export const MCP_RATE_LIMIT_KEY_PREFIX = 'mcp:';

/**
 * Opaque MCP OAuth tokens (`rmcp_...`) carry no readable subject: bucket them by a hash prefix of
 * the token itself, apart from the apps' own `uid:` buckets. A forged token gets its own bucket
 * and fails auth right after.
 */
function mcpTokenBucket(authorization: string | undefined): string | null {
  if (!authorization) return null;
  const [scheme, token] = authorization.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token?.startsWith('rmcp_') || token.length > 512) return null;
  return `${MCP_RATE_LIMIT_KEY_PREFIX}${createHash('sha256').update(token).digest('hex').slice(0, 32)}`;
}

function unverifiedTokenSubject(authorization: string | undefined): string | null {
  if (!authorization) return null;
  const [scheme, token] = authorization.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) return null;
  const payload = token.split('.')[1];
  if (!payload || payload.length > 4096) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
    const uid = claims.user_id ?? claims.sub;
    return typeof uid === 'string' && uid.length > 0 && uid.length <= 128 ? uid : null;
  } catch {
    return null;
  }
}
