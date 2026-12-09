import type { FastifyInstance } from 'fastify';
import { SUPPORTED_SCOPES, apiBaseUrl, mcpResourceUrl } from './oauth-config.js';

/** RFC 9728 protected resource metadata for /mcp. */
export function protectedResourceMetadata() {
  return {
    resource: mcpResourceUrl(),
    authorization_servers: [apiBaseUrl()],
    scopes_supported: [...SUPPORTED_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'Recta',
  };
}

/** RFC 8414 authorization server metadata. */
export function authorizationServerMetadata() {
  const issuer = apiBaseUrl();
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...SUPPORTED_SCOPES],
  };
}

/** Discovery documents, mounted at the root (/.well-known/...). Public, any origin. */
export async function oauthMetadataRoutes(app: FastifyInstance) {
  const schema = { tags: ['OAuth'], hide: false } as const;

  app.get('/.well-known/oauth-protected-resource', { schema: { ...schema, description: 'Protected resource metadata (RFC 9728)' } }, async (_request, reply) =>
    reply.header('Cache-Control', 'public, max-age=3600').send(protectedResourceMetadata())
  );

  app.get('/.well-known/oauth-protected-resource/mcp', { schema: { ...schema, description: 'Protected resource metadata for /mcp (RFC 9728)' } }, async (_request, reply) =>
    reply.header('Cache-Control', 'public, max-age=3600').send(protectedResourceMetadata())
  );

  app.get('/.well-known/oauth-authorization-server', { schema: { ...schema, description: 'Authorization server metadata (RFC 8414)' } }, async (_request, reply) =>
    reply.header('Cache-Control', 'public, max-age=3600').send(authorizationServerMetadata())
  );
}
