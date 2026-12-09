import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';

/**
 * Marks requests the backend makes to itself with app.inject() (the remote MCP tools call the
 * REST routes this way). The secret is random per process, so no outside client can forge it.
 * Used to keep internal calls out of the rate limit: the outer /mcp request already counted.
 */
export const INTERNAL_CALL_HEADER = 'x-recta-internal';
export const INTERNAL_CALL_SECRET = randomBytes(32).toString('base64url');

export function isInternalCall(request: Pick<FastifyRequest, 'headers'>): boolean {
  const value = request.headers[INTERNAL_CALL_HEADER];
  if (typeof value !== 'string' || value.length !== INTERNAL_CALL_SECRET.length) return false;
  return timingSafeEqual(Buffer.from(value), Buffer.from(INTERNAL_CALL_SECRET));
}
