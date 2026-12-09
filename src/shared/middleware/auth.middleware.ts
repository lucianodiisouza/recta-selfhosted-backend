import type { FastifyRequest, FastifyReply } from 'fastify';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { getFirebaseAuth } from '../config/firebase.js';
import { env } from '../config/env.js';
import { verifyJwt } from '../auth/local-auth.js';
import { UnauthorizedError, InvalidTokenError, EmailNotVerifiedError, AppError } from '../errors/index.js';
import { parseClientInfo } from '../http/client-telemetry.js';
import { recordClientSeen } from '../services/client-telemetry.service.js';
import { resolveMcpAccessToken } from '../auth/mcp-token.js';
import { isMethodAllowedForScopes, isRouteBlockedForMcp } from '../auth/mcp-access-policy.js';

/**
 * Authenticated user context injected into requests
 */
export interface AuthUser {
  uid: string;
  email: string;
  emailVerified: boolean;
}

/**
 * Extend Fastify request to include auth user
 */
declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthUser;
    /** 'user': Firebase/local session token. 'mcp': OAuth access token of a remote MCP connection. */
    authKind?: 'user' | 'mcp';
    /** Scopes of the MCP connection ('read', 'write'; write implies read). Only when authKind is 'mcp'. */
    mcpScopes?: McpScope[];
    /** OAuthGrant id of the MCP connection. Only when authKind is 'mcp'. */
    mcpGrantId?: string;
  }
}

export type McpScope = 'read' | 'write';
/** Prefixes of the opaque OAuth tokens issued for remote MCP connections. */
export const MCP_ACCESS_TOKEN_PREFIX = 'rmcp_at_';
export const MCP_REFRESH_TOKEN_PREFIX = 'rmcp_rt_';

/**
 * Extract Bearer token from Authorization header
 */
function extractBearerToken(request: FastifyRequest): string | null {
  const authHeader = request.headers.authorization;
  if (!authHeader) {
    return null;
  }

  const [scheme, token] = authHeader.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) {
    return null;
  }

  return token;
}

/**
 * Authentication middleware
 * Verifies Firebase ID token and injects authUser into request
 *
 * Options:
 * - requireEmailVerified: Require email to be verified (default: true)
 */
export function authMiddleware(options: { requireEmailVerified?: boolean } = {}) {
  const { requireEmailVerified = true } = options;

  return async function authenticate(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    // Extract token from header
    const token = extractBearerToken(request);
    if (!token) {
      throw new UnauthorizedError('Bearer token required');
    }

    // Remote MCP connection: opaque OAuth access token, same in firebase and local mode.
    if (token.startsWith(MCP_ACCESS_TOKEN_PREFIX)) {
      await authenticateMcp(request, reply, token);
      return;
    }

    // Resolve the auth subject from the token according to the configured mode.
    const authUser =
      env.AUTH_MODE === 'local'
        ? verifyLocalToken(request, token)
        : await verifyFirebaseToken(request, token);

    // Check email verification if required. In local mode this is governed by
    // AUTH_REQUIRE_EMAIL_VERIFICATION (self-host often has no mail sender).
    const mustVerifyEmail =
      requireEmailVerified &&
      (env.AUTH_MODE === 'firebase' || env.AUTH_REQUIRE_EMAIL_VERIFICATION);
    if (mustVerifyEmail && !authUser.emailVerified) {
      throw new EmailNotVerifiedError();
    }

    if (!authUser.email) {
      throw new UnauthorizedError('Email is required for authentication');
    }

    request.authUser = authUser;
    request.authKind = 'user';

    // Last-seen platform/version/build (X-Client-Platform, X-App-Version, X-App-Build).
    // Fire-and-forget and throttled: never fails or delays the request.
    recordClientSeen(authUser.uid, parseClientInfo(request.headers), request.log);
  };
}

/** 403 for MCP tokens on routes or methods outside their reach. */
export class InsufficientScopeError extends AppError {
  constructor(message: string = 'This connection is not allowed to do that') {
    super(message, 403, 'insufficient_scope');
  }
}

/**
 * MCP mode: the token was issued by our OAuth server for a user's connection (EPIC-MCP).
 * The email was verified when the user approved the connection, and the token is only valid
 * while the connection is, so the subject counts as verified.
 */
async function authenticateMcp(request: FastifyRequest, reply: FastifyReply, token: string): Promise<void> {
  const ctx = await resolveMcpAccessToken(token, request.log);
  if (!ctx) {
    throw new InvalidTokenError();
  }

  assertMcpAccess(request, reply, ctx.scopes);

  request.authUser = { uid: ctx.user.firebaseUid, email: ctx.user.email, emailVerified: true };
  request.authKind = 'mcp';
  request.mcpScopes = ctx.scopes;
  request.mcpGrantId = ctx.grantId;
  // No recordClientSeen here: it would replace the user's app platform with 'mcp'. MCP use is
  // tracked per connection instead (OAuthGrant.lastUsedAt).
}

/** Blocklist and scope checks for a request carrying an MCP token (see mcp-access-policy.ts). */
function assertMcpAccess(request: FastifyRequest, reply: FastifyReply, scopes: McpScope[] | null): void {
  const method = request.method;
  const routeUrl = request.routeOptions?.url;
  if (isRouteBlockedForMcp(method, routeUrl)) {
    throw new InsufficientScopeError('This route is not available to connected apps');
  }
  if (scopes && !isMethodAllowedForScopes(method, routeUrl, scopes)) {
    reply.header('WWW-Authenticate', 'Bearer error="insufficient_scope", scope="read write"');
    throw new InsufficientScopeError('This connection is read-only');
  }
}

/**
 * Global onRequest guard for MCP tokens: applies the blocklist and the scope rule before body
 * validation and on routes without authMiddleware (/auth/*). An unknown token is left to
 * authMiddleware (401). The lookup is cached, so authMiddleware does not hit the database again.
 */
export async function mcpAccessGuard(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const token = extractBearerToken(request);
  if (!token?.startsWith(MCP_ACCESS_TOKEN_PREFIX)) return;
  assertMcpAccess(request, reply, null);
  const ctx = await resolveMcpAccessToken(token, request.log);
  if (ctx) assertMcpAccess(request, reply, ctx.scopes);
}

/** Token errors caused by the client's token itself, not by the server. */
const ROUTINE_TOKEN_ERRORS = new Set([
  'auth/id-token-expired',
  'auth/id-token-revoked',
  'auth/argument-error',
  'auth/invalid-id-token',
  'auth/user-disabled',
  'auth/user-not-found',
]);

/** Firebase mode: verify a Firebase ID token via firebase-admin. */
async function verifyFirebaseToken(request: FastifyRequest, token: string): Promise<AuthUser> {
  let decodedToken: DecodedIdToken;
  try {
    const auth = getFirebaseAuth();
    decodedToken = await auth.verifyIdToken(token);
  } catch (error) {
    // Expired/revoked/malformed tokens are routine (the client refreshes and retries): debug only.
    // Anything else (e.g. the Admin SDK failing to initialize) is a server problem: one compact warn.
    const code = (error as { code?: string })?.code ?? '';
    if (ROUTINE_TOKEN_ERRORS.has(code)) {
      request.log.debug({ code }, 'Token rejected');
    } else {
      request.log.warn(
        { code: code || undefined, message: error instanceof Error ? error.message : String(error) },
        'Token verification failed'
      );
    }
    throw new InvalidTokenError();
  }
  return {
    uid: decodedToken.uid,
    email: decodedToken.email ?? '',
    emailVerified: decodedToken.email_verified || false,
  };
}

/** Local mode: verify the backend's own HS256 JWT (self-host without Firebase, ADR-0004). */
function verifyLocalToken(request: FastifyRequest, token: string): AuthUser {
  try {
    const payload = verifyJwt(token, env.AUTH_JWT_SECRET as string);
    return {
      uid: payload.sub,
      email: payload.email ?? '',
      emailVerified: payload.email_verified ?? false,
    };
  } catch (error) {
    request.log.debug({ message: error instanceof Error ? error.message : String(error) }, 'Local token rejected');
    throw new InvalidTokenError();
  }
}

/**
 * Get authenticated user from request
 * Throws if user is not authenticated
 */
export function getAuthUser(request: FastifyRequest): AuthUser {
  if (!request.authUser) {
    throw new UnauthorizedError('Authentication required');
  }
  return request.authUser;
}







