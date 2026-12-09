import { randomBytes, randomUUID } from 'node:crypto';
import { prisma } from '../../shared/db/prisma.js';
import { AppError, NotFoundError } from '../../shared/errors/index.js';
import {
  MCP_ACCESS_TOKEN_PREFIX,
  MCP_REFRESH_TOKEN_PREFIX,
  type McpScope,
} from '../../shared/middleware/auth.middleware.js';
import { invalidateMcpGrantCache } from '../../shared/auth/mcp-token.js';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AUTHORIZATION_CODE_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
  mcpResourceUrl,
} from './oauth-config.js';
import { generateToken, hashToken, isValidS256Challenge, verifyPkceS256 } from './oauth-crypto.js';
import {
  MAX_CLIENT_NAME_LENGTH,
  MAX_REDIRECT_URIS,
  formatScope,
  isScopeSubset,
  isValidRedirectUri,
  parseScope,
  redirectUriMatches,
} from './oauth-validation.js';

/** Prefix of authorization codes (opaque, single use; only the hash is stored). */
const AUTHORIZATION_CODE_PREFIX = 'rmcp_ac_';
const MAX_STATE_LENGTH = 2000;

// ============================================================================
// ERRORS
// ============================================================================

/** RFC 6749 / RFC 7591 error for the machine-facing endpoints (token, register). */
export class OAuthProtocolError extends Error {
  constructor(
    public readonly error: string,
    public readonly description: string,
    public readonly statusCode: number = 400
  ) {
    super(description);
  }

  toJSON() {
    return { error: this.error, error_description: this.description };
  }
}

/** 400 for the web consent API, `{ error: { code, message } }` like the rest of the API. */
export class OAuthRequestError extends AppError {
  constructor(code: 'invalid_client' | 'invalid_redirect_uri' | 'invalid_scope' | 'invalid_request', message: string) {
    super(message, 400, code);
  }
}

// ============================================================================
// CLIENT REGISTRATION (RFC 7591)
// ============================================================================

export interface RegisteredClient {
  client_id: string;
  client_id_issued_at: number;
  client_name: string;
  redirect_uris: string[];
  logo_uri?: string;
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: 'none';
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

export async function registerClient(body: unknown): Promise<RegisteredClient> {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;

  const redirectUris = input.redirect_uris;
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > MAX_REDIRECT_URIS) {
    throw new OAuthProtocolError('invalid_redirect_uri', `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} URIs`);
  }
  for (const uri of redirectUris) {
    if (!isValidRedirectUri(uri)) {
      throw new OAuthProtocolError(
        'invalid_redirect_uri',
        'redirect_uris must be https URLs or http loopback URLs (localhost, 127.0.0.1, [::1]) without fragment'
      );
    }
  }

  const rawName = input.client_name;
  if (rawName !== undefined && typeof rawName !== 'string') {
    throw new OAuthProtocolError('invalid_client_metadata', 'client_name must be a string');
  }
  // Control and bidi-override characters could disguise the name on the consent page.
  const name = (rawName ?? '').replace(/\p{C}/gu, '').trim() || 'MCP client';
  if (name.length > MAX_CLIENT_NAME_LENGTH) {
    throw new OAuthProtocolError('invalid_client_metadata', `client_name must have at most ${MAX_CLIENT_NAME_LENGTH} characters`);
  }

  const rawLogo = input.logo_uri;
  let logoUri: string | null = null;
  if (rawLogo !== undefined && rawLogo !== null) {
    if (typeof rawLogo !== 'string' || rawLogo.length > 2000 || !isHttpsUrl(rawLogo)) {
      throw new OAuthProtocolError('invalid_client_metadata', 'logo_uri must be an https URL');
    }
    logoUri = rawLogo;
  }

  if (input.token_endpoint_auth_method !== undefined && input.token_endpoint_auth_method !== 'none') {
    throw new OAuthProtocolError('invalid_client_metadata', 'Only public clients are supported (token_endpoint_auth_method "none")');
  }

  const uniqueUris = [...new Set(redirectUris as string[])];
  const client = await prisma.oAuthClient.create({
    data: {
      id: `rmcp_c_${randomBytes(16).toString('base64url')}`,
      name,
      redirectUris: uniqueUris,
      logoUri,
    },
  });

  return {
    client_id: client.id,
    client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
    client_name: client.name,
    redirect_uris: uniqueUris,
    ...(logoUri ? { logo_uri: logoUri } : {}),
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}

// ============================================================================
// AUTHORIZATION (called by the web consent page with the user's session)
// ============================================================================

function redirectUrisOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

async function loadAuthorizationTarget(clientId: unknown, redirectUri: unknown, scope: unknown) {
  if (typeof clientId !== 'string' || clientId.length === 0 || clientId.length > 200) {
    throw new OAuthRequestError('invalid_client', 'Unknown client');
  }
  const client = await prisma.oAuthClient.findUnique({ where: { id: clientId } });
  if (!client) {
    throw new OAuthRequestError('invalid_client', 'Unknown client');
  }
  if (typeof redirectUri !== 'string' || !redirectUriMatches(redirectUrisOf(client.redirectUris), redirectUri)) {
    throw new OAuthRequestError('invalid_redirect_uri', 'redirect_uri is not registered for this client');
  }
  const scopes = parseScope(scope);
  if (!scopes) {
    throw new OAuthRequestError('invalid_scope', 'scope must be "read" and/or "write"');
  }
  return { client, redirectUri, scopes };
}

export interface AuthorizeInfo {
  client: { id: string; name: string; logoUri: string | null };
  redirectHost: string;
  scopes: McpScope[];
}

export async function getAuthorizeInfo(query: Record<string, unknown>): Promise<AuthorizeInfo> {
  const { client, redirectUri, scopes } = await loadAuthorizationTarget(query.client_id, query.redirect_uri, query.scope);
  return {
    client: { id: client.id, name: client.name, logoUri: client.logoUri },
    redirectHost: new URL(redirectUri).host,
    scopes,
  };
}

export async function authorize(userId: string, body: unknown): Promise<{ redirectTo: string }> {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const { client, redirectUri, scopes } = await loadAuthorizationTarget(input.client_id, input.redirect_uri, input.scope);

  const state = input.state;
  if (state !== undefined && state !== null && (typeof state !== 'string' || state.length > MAX_STATE_LENGTH)) {
    throw new OAuthRequestError('invalid_request', 'state must be a string');
  }
  if (input.decision !== 'allow' && input.decision !== 'deny') {
    throw new OAuthRequestError('invalid_request', 'decision must be "allow" or "deny"');
  }
  if (input.code_challenge_method !== 'S256') {
    throw new OAuthRequestError('invalid_request', 'code_challenge_method must be S256');
  }
  if (typeof input.code_challenge !== 'string' || !isValidS256Challenge(input.code_challenge)) {
    throw new OAuthRequestError('invalid_request', 'code_challenge must be a base64url S256 challenge');
  }
  if (input.resource !== undefined && input.resource !== null && input.resource !== mcpResourceUrl()) {
    throw new OAuthRequestError('invalid_request', `resource must be ${mcpResourceUrl()}`);
  }

  const target = new URL(redirectUri);
  const withState = () => {
    if (typeof state === 'string' && state.length > 0) target.searchParams.set('state', state);
    return { redirectTo: target.toString() };
  };

  if (input.decision === 'deny') {
    target.searchParams.set('error', 'access_denied');
    return withState();
  }

  const scope = formatScope(scopes);
  const code = generateToken(AUTHORIZATION_CODE_PREFIX);
  let reusedGrantId: string | null = null;
  await prisma.$transaction(async (tx) => {
    const existing = await tx.oAuthGrant.findFirst({
      where: { userId, clientId: client.id, revokedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    // Re-approving replaces the connection's tokens: otherwise a client re-approved as read-only
    // would keep refreshing its old read+write tokens while Settings shows "read only".
    if (existing) {
      await tx.oAuthToken.updateMany({ where: { grantId: existing.id, revokedAt: null }, data: { revokedAt: new Date() } });
      reusedGrantId = existing.id;
    }
    const grant = existing
      ? await tx.oAuthGrant.update({ where: { id: existing.id }, data: { scope } })
      : await tx.oAuthGrant.create({ data: { userId, clientId: client.id, scope } });
    await tx.oAuthCode.create({
      data: {
        codeHash: hashToken(code),
        grantId: grant.id,
        redirectUri,
        codeChallenge: input.code_challenge as string,
        scope,
        expiresAt: new Date(Date.now() + AUTHORIZATION_CODE_TTL_SECONDS * 1000),
      },
    });
  });

  if (reusedGrantId) {
    invalidateMcpGrantCache(reusedGrantId);
    logRevocation('oauth_tokens_revoked', reusedGrantId, 'reauthorized');
  }

  target.searchParams.set('code', code);
  return withState();
}

// ============================================================================
// TOKEN ENDPOINT
// ============================================================================

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

function param(input: Record<string, unknown>, name: string): string | undefined {
  const value = input[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

const invalidGrant = (description: string) => new OAuthProtocolError('invalid_grant', description);

/** The refresh token was rotated by a concurrent request between the read and the write. */
class ConcurrentRotationError extends Error {}

export async function exchangeToken(body: unknown): Promise<TokenResponse> {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const grantType = param(input, 'grant_type');
  if (!grantType) throw new OAuthProtocolError('invalid_request', 'grant_type is required');
  if (grantType === 'authorization_code') return exchangeAuthorizationCode(input);
  if (grantType === 'refresh_token') return exchangeRefreshToken(input);
  throw new OAuthProtocolError('unsupported_grant_type', 'Supported grant types: authorization_code, refresh_token');
}

async function requireClient(clientId: string | undefined) {
  if (!clientId) throw new OAuthProtocolError('invalid_request', 'client_id is required');
  const client = await prisma.oAuthClient.findUnique({ where: { id: clientId }, select: { id: true } });
  if (!client) throw new OAuthProtocolError('invalid_client', 'Unknown client', 401);
  return client;
}

async function exchangeAuthorizationCode(input: Record<string, unknown>): Promise<TokenResponse> {
  const code = param(input, 'code');
  const redirectUri = param(input, 'redirect_uri');
  const verifier = param(input, 'code_verifier');
  const clientId = param(input, 'client_id');
  if (!code || !redirectUri || !verifier) {
    throw new OAuthProtocolError('invalid_request', 'code, redirect_uri and code_verifier are required');
  }
  const client = await requireClient(clientId);

  const row = await prisma.oAuthCode.findUnique({
    where: { codeHash: hashToken(code) },
    include: { grant: { select: { id: true, clientId: true, revokedAt: true } } },
  });
  if (!row) throw invalidGrant('Invalid authorization code');

  // Client, redirect and PKCE first: only the holder of the verifier can trigger the replay
  // revocation below, so a leaked used code alone can't cut someone's connection.
  if (row.grant.clientId !== client.id) throw invalidGrant('Authorization code was issued to another client');
  if (row.redirectUri !== redirectUri) throw invalidGrant('redirect_uri does not match the authorization request');
  if (!verifyPkceS256(verifier, row.codeChallenge)) throw invalidGrant('PKCE verification failed');
  if (row.usedAt) {
    // A replayed code may have been intercepted: cut what the first exchange issued.
    await revokeGrantTokens(row.grantId, 'code_replay');
    throw invalidGrant('Authorization code already used');
  }
  if (row.expiresAt.getTime() <= Date.now()) throw invalidGrant('Authorization code expired');
  if (row.grant.revokedAt) throw invalidGrant('Connection revoked');

  // Single use, also under concurrent exchanges.
  const claimed = await prisma.oAuthCode.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date() } });
  if (claimed.count === 0) {
    await revokeGrantTokens(row.grantId, 'code_replay');
    throw invalidGrant('Authorization code already used');
  }

  return issueTokenPair(row.grantId, client.id, row.scope);
}

/** Re-presenting a refresh token rotated less than this ago is refused but not treated as theft. */
export const REFRESH_REUSE_GRACE_MS = 10_000;

async function exchangeRefreshToken(input: Record<string, unknown>): Promise<TokenResponse> {
  const refreshToken = param(input, 'refresh_token');
  if (!refreshToken) throw new OAuthProtocolError('invalid_request', 'refresh_token is required');
  const clientId = param(input, 'client_id');

  const row = await prisma.oAuthToken.findUnique({
    where: { tokenHash: hashToken(refreshToken) },
    include: { grant: { select: { id: true, clientId: true, revokedAt: true } } },
  });
  if (!row || row.kind !== 'REFRESH') throw invalidGrant('Invalid refresh token');
  if (clientId && clientId !== row.grant.clientId) throw invalidGrant('Refresh token was issued to another client');

  if (row.revokedAt) {
    // Rotated a moment ago: most likely the same client retrying or refreshing twice at once,
    // not a stolen copy. Refuse without killing the connection.
    const justRotated = row.replacedById && Date.now() - row.revokedAt.getTime() < REFRESH_REUSE_GRACE_MS;
    if (row.replacedById && !justRotated) {
      // Reuse of a rotated refresh token: someone else holds a copy. Kill the connection.
      await revokeGrant(row.grantId, 'refresh_token_reuse');
    }
    throw invalidGrant('Refresh token revoked');
  }
  if (row.expiresAt.getTime() <= Date.now()) throw invalidGrant('Refresh token expired');
  if (row.grant.revokedAt) throw invalidGrant('Connection revoked');

  const granted = parseScope(row.scope) ?? ['read'];
  let scope = formatScope(granted);
  if (input.scope !== undefined) {
    const requested = parseScope(input.scope);
    if (!requested || !isScopeSubset(requested, granted)) {
      throw new OAuthProtocolError('invalid_scope', 'scope exceeds what the user granted');
    }
    scope = formatScope(requested);
  }

  return issueTokenPair(row.grantId, row.grant.clientId, scope, row.id);
}

/**
 * New access + refresh pair. With `rotateFromId`, the old refresh token is revoked and linked to
 * the new one in the same transaction; if it was rotated concurrently, that counts as reuse.
 */
async function issueTokenPair(grantId: string, clientId: string, scope: string, rotateFromId?: string): Promise<TokenResponse> {
  const accessToken = generateToken(MCP_ACCESS_TOKEN_PREFIX);
  const refreshToken = generateToken(MCP_REFRESH_TOKEN_PREFIX);
  const now = new Date();

  try {
    await prisma.$transaction(async (tx) => {
      const refreshId = randomUUID();
      if (rotateFromId) {
        const rotated = await tx.oAuthToken.updateMany({
          where: { id: rotateFromId, revokedAt: null },
          data: { revokedAt: now, replacedById: refreshId },
        });
        if (rotated.count === 0) throw new ConcurrentRotationError();
      }
      await tx.oAuthToken.create({
        data: {
          tokenHash: hashToken(accessToken),
          grantId,
          kind: 'ACCESS',
          scope,
          expiresAt: new Date(now.getTime() + ACCESS_TOKEN_TTL_SECONDS * 1000),
        },
      });
      await tx.oAuthToken.create({
        data: {
          id: refreshId,
          tokenHash: hashToken(refreshToken),
          grantId,
          kind: 'REFRESH',
          scope,
          expiresAt: new Date(now.getTime() + REFRESH_TOKEN_TTL_SECONDS * 1000),
        },
      });
      await tx.oAuthGrant.update({ where: { id: grantId }, data: { lastUsedAt: now } });
      await tx.oAuthClient.update({ where: { id: clientId }, data: { lastUsedAt: now } });
    });
  } catch (error) {
    if (error instanceof ConcurrentRotationError) {
      // Lost a race with a simultaneous refresh of the same token (see REFRESH_REUSE_GRACE_MS).
      throw invalidGrant('Refresh token revoked');
    }
    throw error;
  }

  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: refreshToken,
    scope,
  };
}

// ============================================================================
// REVOCATION
// ============================================================================

/** Why a whole connection ended (stored on the grant). */
export type GrantRevocationReason = 'user_disconnect' | 'client_revoke' | 'refresh_token_reuse';
/** Why a connection's tokens were cut while the connection stays. */
export type TokenRevocationReason = 'code_replay' | 'reauthorized';

/**
 * One structured line per revocation, in the same JSON shape as the request logs, so "who cut
 * this connection" can be answered from the logs. Ids and the reason only: never tokens.
 */
function logRevocation(event: 'oauth_grant_revoked' | 'oauth_tokens_revoked', grantId: string, reason: string): void {
  if (process.env.NODE_ENV === 'test') return;
  process.stdout.write(`${JSON.stringify({ level: 30, time: Date.now(), msg: event, grantId, reason })}\n`);
}

/** Revoke every live token of a grant (the grant itself stays). */
export async function revokeGrantTokens(grantId: string, reason: TokenRevocationReason): Promise<void> {
  await prisma.oAuthToken.updateMany({ where: { grantId, revokedAt: null }, data: { revokedAt: new Date() } });
  invalidateMcpGrantCache(grantId);
  logRevocation('oauth_tokens_revoked', grantId, reason);
}

/** Revoke a grant (the connection) and all its tokens, recording why. */
export async function revokeGrant(grantId: string, reason: GrantRevocationReason): Promise<void> {
  const now = new Date();
  const [ended] = await prisma.$transaction([
    prisma.oAuthGrant.updateMany({ where: { id: grantId, revokedAt: null }, data: { revokedAt: now, revokedReason: reason } }),
    prisma.oAuthToken.updateMany({ where: { grantId, revokedAt: null }, data: { revokedAt: now } }),
  ]);
  invalidateMcpGrantCache(grantId);
  if (ended.count > 0) logRevocation('oauth_grant_revoked', grantId, reason);
}

/**
 * RFC 7009. Unknown tokens are ignored (the endpoint always answers 200). Revoking a refresh
 * token ends the connection; revoking an access token ends only that token.
 */
export async function revokeToken(body: unknown): Promise<void> {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const token = param(input, 'token');
  if (!token || token.length > 512) return;
  const clientId = param(input, 'client_id');

  const row = await prisma.oAuthToken.findUnique({
    where: { tokenHash: hashToken(token) },
    select: { id: true, kind: true, grantId: true, grant: { select: { clientId: true } } },
  });
  if (!row) return;
  if (clientId && clientId !== row.grant.clientId) return;

  if (row.kind === 'REFRESH') {
    await revokeGrant(row.grantId, 'client_revoke');
  } else {
    await prisma.oAuthToken.updateMany({ where: { id: row.id, revokedAt: null }, data: { revokedAt: new Date() } });
    invalidateMcpGrantCache(row.grantId);
  }
}

// ============================================================================
// CONNECTIONS (Settings > Integrations)
// ============================================================================

export interface Connection {
  id: string;
  clientName: string;
  clientLogoUri: string | null;
  scopes: McpScope[];
  createdAt: Date;
  lastUsedAt: Date | null;
}

export async function listConnections(userId: string): Promise<Connection[]> {
  const grants = await prisma.oAuthGrant.findMany({
    where: { userId, revokedAt: null },
    orderBy: { createdAt: 'desc' },
    include: { client: { select: { name: true, logoUri: true } } },
  });
  return grants.map((g) => ({
    id: g.id,
    clientName: g.client.name,
    clientLogoUri: g.client.logoUri,
    scopes: parseScope(g.scope) ?? ['read'],
    createdAt: g.createdAt,
    lastUsedAt: g.lastUsedAt,
  }));
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function deleteConnection(userId: string, grantId: string): Promise<void> {
  if (!UUID_PATTERN.test(grantId)) throw new NotFoundError('Connection');
  const grant = await prisma.oAuthGrant.findFirst({ where: { id: grantId, userId, revokedAt: null }, select: { id: true } });
  if (!grant) throw new NotFoundError('Connection');
  await revokeGrant(grant.id, 'user_disconnect');
}
