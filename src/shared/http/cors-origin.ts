/**
 * Decides whether a browser Origin may call the API.
 *
 * Matches on the parsed hostname, never on substrings: `https://recta.app.evil.com`
 * or `http://localhost.evil.com` must not pass.
 */
export function isOriginAllowed(
  origin: string | undefined,
  { isProduction, allowedOrigins }: { isProduction: boolean; allowedOrigins?: string }
): boolean {
  // Requests without an Origin (mobile apps, curl, server-to-server) aren't subject to CORS
  if (!origin) return true;

  // Exact operator-configured origins (self-hosted frontend on another origin).
  const allowedList = (allowedOrigins ?? '').split(',').map((o) => o.trim()).filter(Boolean);
  if (allowedList.includes(origin)) return true;

  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }

  const { protocol, hostname } = url;

  // Localhost is a development convenience only; never trusted in production
  // (any local process/page could otherwise call the deployed API credentialed).
  if (
    !isProduction &&
    (protocol === 'http:' || protocol === 'https:') &&
    (hostname === 'localhost' || hostname === '127.0.0.1')
  ) {
    return true;
  }

  // recta.app and its subdomains, HTTPS only
  return protocol === 'https:' && (hostname === 'recta.app' || hostname.endsWith('.recta.app'));
}

/**
 * Paths any browser origin may call without credentials: OAuth discovery and the machine-facing
 * OAuth endpoints, plus the MCP endpoint (browser-based MCP clients such as the MCP Inspector).
 * They authenticate with bearer tokens or PKCE, never cookies. The consent and connection
 * routes (/oauth/authorize, /oauth/connections) are not here: they keep the app's CORS rules.
 */
const PUBLIC_CORS_PATHS = new Set(['/oauth/token', '/oauth/register', '/oauth/revoke', '/mcp']);

export function isPublicCorsPath(url: string): boolean {
  const path = url.split('?')[0].replace(/\/+$/, '') || '/';
  return PUBLIC_CORS_PATHS.has(path) || path.startsWith('/.well-known/');
}
