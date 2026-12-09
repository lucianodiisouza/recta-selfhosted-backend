import type { McpScope } from '../../shared/middleware/auth.middleware.js';

/**
 * Pure validation rules of the OAuth server: redirect URIs (RFC 8252 / OAuth 2.1) and scopes.
 */

export const MAX_REDIRECT_URI_LENGTH = 2000;
export const MAX_REDIRECT_URIS = 10;
export const MAX_CLIENT_NAME_LENGTH = 100;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function isLoopback(url: URL): boolean {
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
}

/**
 * Whether a client may register this redirect URI: `https://` on any host, or `http://` on a
 * loopback host (localhost, 127.0.0.1, [::1]) with any port (RFC 8252 section 7.3).
 * No fragment, no credentials, nothing else (`javascript:`, `data:`, custom schemes...).
 */
export function isValidRedirectUri(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_REDIRECT_URI_LENGTH) return false;
  if (value.includes('#')) return false;
  const url = parseUrl(value);
  if (!url) return false;
  if (url.username || url.password) return false;
  if (url.protocol === 'https:') return url.hostname.length > 0;
  return isLoopback(url);
}

/**
 * Whether a redirect URI sent in an authorization request matches one the client registered.
 * Exact string match, except that a loopback URI may use any port (native apps pick a free
 * port at runtime; RFC 8252 section 7.3).
 */
export function redirectUriMatches(registered: readonly string[], requested: string): boolean {
  if (!isValidRedirectUri(requested)) return false;
  if (registered.includes(requested)) return true;
  const req = parseUrl(requested);
  if (!req || !isLoopback(req)) return false;
  return registered.some((candidate) => {
    const reg = parseUrl(candidate);
    return (
      !!reg &&
      isLoopback(reg) &&
      reg.hostname === req.hostname &&
      reg.pathname === req.pathname &&
      reg.search === req.search
    );
  });
}

/**
 * Parse a space-separated scope string. Missing or empty means everything (`read write`);
 * `write` implies `read`. Returns null when it names an unknown scope.
 */
export function parseScope(scope: unknown): McpScope[] | null {
  if (scope === undefined || scope === null) return ['read', 'write'];
  if (typeof scope !== 'string') return null;
  const parts = scope.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return ['read', 'write'];
  const set = new Set<string>();
  for (const part of parts) {
    if (part !== 'read' && part !== 'write') return null;
    set.add(part);
  }
  return set.has('write') ? ['read', 'write'] : ['read'];
}

/** Scopes as stored and returned on the wire: `read` or `read write`. */
export function formatScope(scopes: readonly McpScope[]): string {
  return scopes.includes('write') ? 'read write' : 'read';
}

/** Whether `requested` is within `granted` (used to narrow scope on refresh). */
export function isScopeSubset(requested: readonly McpScope[], granted: readonly McpScope[]): boolean {
  return requested.every((s) => granted.includes(s));
}
