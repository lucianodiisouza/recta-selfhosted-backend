import type { McpScope } from '../middleware/auth.middleware.js';

/**
 * What a remote MCP access token (`rmcp_at_`) may reach. Everything else on the API works with
 * it, under the user's normal household authorization; these rules only take access away.
 *
 * Routes are matched on Fastify's route pattern (request.routeOptions.url), so path params and
 * query strings cannot dodge the list.
 */

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | '*';

export interface McpBlockedRoute {
  method: Method;
  url: string;
  why: string;
}

/** Whole areas an MCP token never reaches. */
export const MCP_BLOCKED_PREFIXES: readonly string[] = [
  '/oauth', // managing connections, consent and tokens
  '/auth', // sessions and accounts
];

/** Single routes an MCP token never reaches. Each must exist (checked by a test). */
export const MCP_BLOCKED_ROUTES: readonly McpBlockedRoute[] = [
  // Account
  { method: 'DELETE', url: '/users/me', why: 'account deletion' },
  { method: 'POST', url: '/users/me/reset', why: 'account reset' },
  // Household lifecycle and membership
  { method: 'DELETE', url: '/households/:householdId', why: 'household deletion' },
  { method: 'POST', url: '/households/:householdId/leave', why: 'leaving a household' },
  { method: 'POST', url: '/households/:householdId/transfer-ownership', why: 'ownership transfer' },
  { method: 'PATCH', url: '/households/:householdId/members/:memberId', why: 'member role change' },
  { method: 'DELETE', url: '/households/:householdId/members/:memberId', why: 'member removal' },
  { method: 'PATCH', url: '/households/:householdId/members/me/personal-account-access', why: 'sharing settings' },
  { method: 'PATCH', url: '/households/:householdId/members/me/shared-account-ids', why: 'sharing settings' },
  // Invites
  { method: 'POST', url: '/households/:householdId/invite', why: 'sending invites' },
  { method: 'GET', url: '/households/:householdId/invites', why: 'invite list (third-party emails)' },
  { method: 'GET', url: '/households/invites/pending', why: 'invites' },
  { method: 'POST', url: '/households/invites/:inviteId/accept', why: 'joining a household' },
  { method: 'POST', url: '/households/invites/:inviteId/reject', why: 'invites' },
  { method: 'DELETE', url: '/households/invites/:inviteId', why: 'invites' },
  // Join codes
  { method: 'POST', url: '/households/:householdId/join-codes', why: 'join codes' },
  { method: 'GET', url: '/households/:householdId/join-codes/active', why: 'join codes' },
  { method: 'DELETE', url: '/households/:householdId/join-codes/:joinCodeId', why: 'join codes' },
  { method: 'GET', url: '/households/join/:code', why: 'join codes' },
  { method: 'POST', url: '/households/join/:code', why: 'joining a household' },
];

/** Routes a read-only token may call with any method: the MCP endpoint itself (JSON-RPC over POST). */
export const MCP_SCOPE_EXEMPT_ROUTES: readonly string[] = ['/mcp'];

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function matchesPrefix(url: string, prefix: string): boolean {
  return url === prefix || url.startsWith(`${prefix}/`);
}

/** Whether an MCP token is denied this route (method + Fastify route pattern). */
export function isRouteBlockedForMcp(method: string, routeUrl: string | undefined): boolean {
  if (!routeUrl) return false;
  const m = method.toUpperCase();
  if (MCP_BLOCKED_PREFIXES.some((p) => matchesPrefix(routeUrl, p))) return true;
  return MCP_BLOCKED_ROUTES.some(
    (r) => r.url === routeUrl && (r.method === '*' || r.method === m || (r.method === 'GET' && m === 'HEAD'))
  );
}

/** Whether the token's scopes allow the method: `read` only reads, `write` does everything. */
export function isMethodAllowedForScopes(
  method: string,
  routeUrl: string | undefined,
  scopes: readonly McpScope[]
): boolean {
  if (scopes.includes('write')) return true;
  if (READ_METHODS.has(method.toUpperCase())) return true;
  return !!routeUrl && MCP_SCOPE_EXEMPT_ROUTES.includes(routeUrl);
}
