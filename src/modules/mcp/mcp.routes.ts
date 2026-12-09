import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { authMiddleware } from '../../shared/middleware/auth.middleware.js';
import { env } from '../../shared/config/env.js';
import { bindApi, type ApiFn } from './api-client.js';
import { createMcpServer } from './server.js';

export interface McpRoutesOptions {
  /**
   * Authenticates the /mcp request and sets authUser, authKind, mcpScopes and mcpGrantId.
   * Defaults to authMiddleware(); tests inject a fake.
   */
  authenticate?: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  /** Builds the API client of the tools for one request. Defaults to app.inject() via callApi. */
  apiFactory?: (app: FastifyInstance, request: FastifyRequest) => ApiFn;
  /** Public base URL of this API (OAuth resource metadata lives under it). Defaults to env.PUBLIC_API_URL. */
  publicApiUrl?: string;
}

/** Big statements go through recta_match_statement (up to 2000 rows) in one JSON-RPC body. */
const MCP_BODY_LIMIT = 4 * 1024 * 1024;

function hasBearerToken(request: FastifyRequest): boolean {
  const [scheme, token] = (request.headers.authorization ?? '').split(' ');
  return scheme?.toLowerCase() === 'bearer' && Boolean(token);
}

/**
 * Remote MCP endpoint (EPIC-MCP phase 4): Streamable HTTP, stateless, one McpServer + transport
 * per POST. Only OAuth access tokens issued for MCP connections (authKind 'mcp') are accepted.
 * Register at the root (no prefix): the resource is `${PUBLIC_API_URL}/mcp`.
 */
export async function mcpRoutes(app: FastifyInstance, options: McpRoutesOptions = {}) {
  const authenticate = options.authenticate ?? authMiddleware();
  const apiFactory = options.apiFactory ?? bindApi;
  const resourceMetadataUrl = `${options.publicApiUrl ?? env.PUBLIC_API_URL}/.well-known/oauth-protected-resource`;

  function challenge(reply: FastifyReply, tokenSent: boolean, message: string) {
    const params = [`resource_metadata="${resourceMetadataUrl}"`];
    if (tokenSent) params.push('error="invalid_token"');
    return reply
      .code(401)
      .header('WWW-Authenticate', `Bearer ${params.join(', ')}`)
      .send({ success: false, error: { code: tokenSent ? 'INVALID_TOKEN' : 'UNAUTHORIZED', message } });
  }

  app.post('/mcp', { bodyLimit: MCP_BODY_LIMIT, schema: { hide: true } }, async (request, reply) => {
    const tokenSent = hasBearerToken(request);
    try {
      await authenticate(request, reply);
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      if (status === 401 || status === 403) {
        return challenge(reply, tokenSent, tokenSent ? 'Invalid or expired token' : 'Bearer token required');
      }
      throw error;
    }
    // Firebase/app session tokens are not accepted here: MCP clients must go through OAuth.
    if (request.authKind !== 'mcp' || !request.authUser) {
      return challenge(reply, true, 'An MCP access token is required');
    }

    // JSON-RPC batches (dropped from the MCP spec in 2025-06-18) would run up to 100 tool calls
    // in parallel inside one rate-limited request: one message per POST.
    if (Array.isArray(request.body)) {
      return reply.code(400).send({
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Batch requests are not supported: send one JSON-RPC message per request.' },
        id: null,
      });
    }

    const server = createMcpServer({
      api: apiFactory(app, request),
      scopes: request.mcpScopes ?? [],
      log: request.log,
      grantId: request.mcpGrantId,
    });
    // JSON responses instead of SSE: every tool is plain request/response (no progress or
    // server-initiated messages), and a single JSON body survives any proxy without buffering issues.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });

    // The transport writes to the raw response, so Fastify's onSend hooks (compress) never run.
    // Headers that onRequest hooks put on the Fastify reply (CORS, ...) are carried over by hand.
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) reply.raw.setHeader(name, value as string | number | string[]);
    }
    reply.hijack();
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch (error) {
      request.log.error({ err: error }, 'MCP request failed');
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'content-type': 'application/json' });
        reply.raw.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null }));
      }
    }
  });

  // Stateless server: no SSE stream to open (GET) and no session to end (DELETE).
  const methodNotAllowed = async (_request: FastifyRequest, reply: FastifyReply) =>
    reply
      .code(405)
      .header('Allow', 'POST')
      .send({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  app.get('/mcp', { schema: { hide: true } }, methodNotAllowed);
  app.delete('/mcp', { schema: { hide: true } }, methodNotAllowed);
}
