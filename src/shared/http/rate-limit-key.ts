/**
 * Rate limit bucket for a request: the client IP, and nothing else.
 *
 * The limiter runs at onRequest, before authentication, so any subject read from
 * a token here would be unverified: a forged JWT with a rotating `sub` (or a
 * forged opaque MCP token) would mint a fresh bucket per request and bypass
 * the limit entirely. Bucketing by IP only is safe as long as request.ip is
 * trustworthy, which is what TRUST_PROXY controls (see trust-proxy.ts):
 * unset/false means the socket address; behind a reverse proxy, set the hop
 * count or the proxy IPs/CIDRs so X-Forwarded-For is only honored from them.
 */
export function rateLimitKey(ip: string): string {
  return `ip:${ip}`;
}
