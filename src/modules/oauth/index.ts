import type { FastifyInstance } from 'fastify';
import { oauthMetadataRoutes } from './oauth-metadata.routes.js';
import { oauthRoutes } from './oauth.routes.js';

export { cleanupExpiredOAuthRecords } from './oauth-cleanup.js';

/**
 * OAuth server for remote MCP connections (EPIC-MCP). Registered at the root, only when
 * MCP_ENABLED: /.well-known/oauth-* discovery and /oauth/*.
 */
export async function oauthPlugin(app: FastifyInstance) {
  await app.register(oauthMetadataRoutes);
  await app.register(oauthRoutes, { prefix: '/oauth' });
}
