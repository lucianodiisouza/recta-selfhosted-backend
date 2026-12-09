import { env } from '../../shared/config/env.js';
import type { McpScope } from '../../shared/middleware/auth.middleware.js';

/** Public URLs of the OAuth server, without trailing slash. */
export function apiBaseUrl(): string {
  return env.PUBLIC_API_URL.replace(/\/+$/, '');
}

export function webBaseUrl(): string {
  return env.PUBLIC_WEB_URL.replace(/\/+$/, '');
}

/** The protected resource the tokens are for (RFC 8707 / RFC 9728). */
export function mcpResourceUrl(): string {
  return `${apiBaseUrl()}/mcp`;
}

export const SUPPORTED_SCOPES: readonly McpScope[] = ['read', 'write'];

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60; // 1 hour
export const REFRESH_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60; // 90 days
export const AUTHORIZATION_CODE_TTL_SECONDS = 10 * 60; // 10 minutes
