import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import formbody from '@fastify/formbody';
import { authMiddleware, getAuthUser } from '../../shared/middleware/auth.middleware.js';
import { getUserByFirebaseUid } from '../../shared/middleware/authorization.middleware.js';
import { ForbiddenError } from '../../shared/errors/index.js';
import {
  OAuthProtocolError,
  authorize,
  deleteConnection,
  exchangeToken,
  getAuthorizeInfo,
  listConnections,
  registerClient,
  revokeToken,
} from './oauth.service.js';
import { webBaseUrl } from './oauth-config.js';

/** Dynamic client registrations allowed per IP per hour. */
// Hosted clients (Claude.ai, ChatGPT) register from a few shared egress IPs: a small per-IP
// budget would let one person lock everyone out. Unused clients are cleaned up (oauth-cleanup.ts).
export const REGISTER_RATE_LIMIT_PER_HOUR = 300;

function sendProtocolError(reply: FastifyReply, error: unknown) {
  if (error instanceof OAuthProtocolError) {
    return reply.code(error.statusCode).send(error.toJSON());
  }
  throw error;
}

/** The consent and connection routes are for the user's own session, never for an MCP token. */
async function requireUserSession(request: FastifyRequest): Promise<void> {
  if (request.authKind !== 'user') {
    throw new ForbiddenError('Use your Recta session for this action');
  }
}

async function currentUser(request: FastifyRequest) {
  const authUser = getAuthUser(request);
  return getUserByFirebaseUid(authUser.uid, authUser.email, authUser.emailVerified);
}

const errorSchema = {
  type: 'object',
  properties: { error: { type: 'string' }, error_description: { type: 'string' } },
};

const scopesSchema = { type: 'array', items: { type: 'string', enum: ['read', 'write'] } };

/**
 * OAuth 2.1 authorization server for remote MCP clients (EPIC-MCP), mounted at /oauth.
 *
 * Machine-facing (public, any origin, RFC error format): POST /register, /token, /revoke.
 * Web-facing (user session, API error format): /authorize/info, /authorize, /connections.
 */
export async function oauthRoutes(app: FastifyInstance) {
  // The token and revocation endpoints receive application/x-www-form-urlencoded (RFC 6749).
  // Registered here only: the rest of the API stays JSON.
  await app.register(formbody);

  // ==========================================================================
  // MACHINE-FACING
  // ==========================================================================

  /**
   * POST /oauth/register
   * Dynamic client registration (RFC 7591), public clients only.
   */
  app.post(
    '/register',
    {
      config: {
        rateLimit: {
          max: REGISTER_RATE_LIMIT_PER_HOUR,
          timeWindow: '1 hour',
          keyGenerator: (request: FastifyRequest) => `oauth-register:${request.ip}`,
        },
      },
      schema: {
        description: 'Dynamic client registration (RFC 7591). Public clients with PKCE only.',
        tags: ['OAuth'],
        response: {
          201: {
            type: 'object',
            properties: {
              client_id: { type: 'string' },
              client_id_issued_at: { type: 'number' },
              client_name: { type: 'string' },
              redirect_uris: { type: 'array', items: { type: 'string' } },
              logo_uri: { type: 'string' },
              grant_types: { type: 'array', items: { type: 'string' } },
              response_types: { type: 'array', items: { type: 'string' } },
              token_endpoint_auth_method: { type: 'string' },
            },
          },
          400: errorSchema,
        },
      },
    },
    async (request, reply) => {
      try {
        const client = await registerClient(request.body);
        return reply.code(201).header('Cache-Control', 'no-store').send(client);
      } catch (error) {
        return sendProtocolError(reply, error);
      }
    }
  );

  /**
   * POST /oauth/token
   * authorization_code (with PKCE) and refresh_token (with rotation) grants.
   */
  app.post(
    '/token',
    {
      schema: {
        description: 'OAuth token endpoint: authorization_code with PKCE S256, refresh_token with rotation.',
        tags: ['OAuth'],
        response: {
          200: {
            type: 'object',
            properties: {
              access_token: { type: 'string' },
              token_type: { type: 'string' },
              expires_in: { type: 'number' },
              refresh_token: { type: 'string' },
              scope: { type: 'string' },
            },
          },
          400: errorSchema,
          401: errorSchema,
        },
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
      try {
        return reply.send(await exchangeToken(request.body));
      } catch (error) {
        return sendProtocolError(reply, error);
      }
    }
  );

  /**
   * POST /oauth/revoke
   * Token revocation (RFC 7009). Always 200.
   */
  app.post(
    '/revoke',
    {
      schema: {
        description: 'Token revocation (RFC 7009). Revoking a refresh token ends the connection. Always 200.',
        tags: ['OAuth'],
      },
    },
    async (request, reply) => {
      await revokeToken(request.body);
      return reply.code(200).header('Cache-Control', 'no-store').send();
    }
  );

  /**
   * GET /oauth/authorize
   * The advertised authorization endpoint. It lives on the issuer's origin because some clients
   * (ChatGPT/Codex) refuse an authorization endpoint on another origin; it only hands the
   * browser, query untouched, to the consent page in the web app. The target host is fixed.
   */
  app.get(
    '/authorize',
    { schema: { description: 'Authorization endpoint: redirects to the consent page', tags: ['OAuth'] } },
    async (request, reply) => {
      const raw = request.raw.url ?? '';
      const queryStart = raw.indexOf('?');
      const query = queryStart >= 0 ? raw.slice(queryStart) : '';
      return reply.header('Cache-Control', 'no-store').redirect(302, `${webBaseUrl()}/oauth/authorize${query}`);
    }
  );

  // ==========================================================================
  // WEB-FACING (consent page and Settings > Integrations)
  // ==========================================================================

  const userAuth = [authMiddleware(), requireUserSession];

  /**
   * GET /oauth/authorize/info
   * What the consent page shows: client, redirect host and requested scopes.
   */
  app.get(
    '/authorize/info',
    {
      preHandler: userAuth,
      schema: {
        description: 'Validate an authorization request and describe it for the consent page',
        tags: ['OAuth'],
        security: [{ bearerAuth: [] }],
        querystring: {
          type: 'object',
          properties: {
            client_id: { type: 'string' },
            redirect_uri: { type: 'string' },
            scope: { type: 'string' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean' },
              data: {
                type: 'object',
                properties: {
                  client: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      name: { type: 'string' },
                      logoUri: { type: 'string', nullable: true },
                    },
                  },
                  redirectHost: { type: 'string' },
                  scopes: scopesSchema,
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const info = await getAuthorizeInfo(request.query as Record<string, unknown>);
      return reply.send({ success: true, data: info });
    }
  );

  /**
   * POST /oauth/authorize
   * The user's decision on the consent page. Returns where the browser goes next.
   */
  app.post(
    '/authorize',
    {
      preHandler: userAuth,
      schema: {
        description: 'Approve or deny an authorization request; returns the client redirect URL',
        tags: ['OAuth'],
        security: [{ bearerAuth: [] }],
        body: {
          type: 'object',
          properties: {
            client_id: { type: 'string' },
            redirect_uri: { type: 'string' },
            code_challenge: { type: 'string' },
            code_challenge_method: { type: 'string' },
            scope: { type: 'string' },
            state: { type: 'string' },
            resource: { type: 'string' },
            decision: { type: 'string', enum: ['allow', 'deny'] },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean' },
              data: { type: 'object', properties: { redirectTo: { type: 'string' } } },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const user = await currentUser(request);
      const result = await authorize(user.id, request.body);
      return reply.header('Cache-Control', 'no-store').send({ success: true, data: result });
    }
  );

  /**
   * GET /oauth/connections
   * The user's active MCP connections, newest first.
   */
  app.get(
    '/connections',
    {
      preHandler: userAuth,
      schema: {
        description: 'List the active connections (apps the user authorized)',
        tags: ['OAuth'],
        security: [{ bearerAuth: [] }],
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean' },
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string', format: 'uuid' },
                    clientName: { type: 'string' },
                    clientLogoUri: { type: 'string', nullable: true },
                    scopes: scopesSchema,
                    createdAt: { type: 'string', format: 'date-time' },
                    lastUsedAt: { type: 'string', format: 'date-time', nullable: true },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const user = await currentUser(request);
      const connections = await listConnections(user.id);
      return reply.send({ success: true, data: connections });
    }
  );

  /**
   * DELETE /oauth/connections/:id
   * Disconnect an app: revokes the grant and every token it holds, effective immediately.
   */
  app.delete<{ Params: { id: string } }>(
    '/connections/:id',
    {
      preHandler: userAuth,
      schema: {
        description: 'Revoke a connection and all its tokens',
        tags: ['OAuth'],
        security: [{ bearerAuth: [] }],
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      },
    },
    async (request, reply) => {
      const user = await currentUser(request);
      await deleteConnection(user.id, request.params.id);
      return reply.code(204).send();
    }
  );
}
