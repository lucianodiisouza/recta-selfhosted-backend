/**
 * Proxy mode: when PROXY_TARGET is set, this process forwards every request to that origin
 * instead of serving the API. Used while moving hosts: the old deploy keeps its URL alive (apps
 * already in the field call it) and hands everything to the new one, which owns the database.
 *
 * No database, Firebase or migrations here. The upstream sees the original client in
 * X-Forwarded-For (leftmost entry), so its per-IP rate limit still buckets clients separately.
 */
import http, { type IncomingHttpHeaders } from 'node:http';
import { Readable } from 'node:stream';

// Hop-by-hop headers (RFC 9110 §7.6.1) plus host, which fetch sets from the target URL.
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);

export function upstreamHeaders(incoming: IncomingHttpHeaders, remoteAddress: string | undefined): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined || HOP_BY_HOP.has(name)) continue;
    if (Array.isArray(value)) value.forEach((v) => headers.append(name, v));
    else headers.set(name, value);
  }
  if (remoteAddress) {
    const prior = headers.get('x-forwarded-for');
    headers.set('x-forwarded-for', prior ? `${prior}, ${remoteAddress}` : remoteAddress);
  }
  // fetch decodes compressed bodies, so ask for an uncompressed one and stream it as is.
  headers.set('accept-encoding', 'identity');
  return headers;
}

export function downstreamHeaders(upstream: Headers): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  upstream.forEach((value, name) => {
    if (HOP_BY_HOP.has(name) || name === 'content-encoding' || name === 'content-length') return;
    if (name === 'set-cookie') return;
    out[name] = value;
  });
  const cookies = upstream.getSetCookie();
  if (cookies.length > 0) out['set-cookie'] = cookies;
  return out;
}

export async function startProxy(target: string): Promise<http.Server> {
  const origin = new URL(target).origin;
  const port = Number(process.env.PORT) || 3000;

  const server = http.createServer(async (req, res) => {
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    try {
      const upstream = await fetch(origin + (req.url ?? '/'), {
        method: req.method,
        headers: upstreamHeaders(req.headers, req.socket.remoteAddress),
        body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
        // Required by Node's fetch for a streamed request body.
        duplex: 'half',
        redirect: 'manual',
        signal: AbortSignal.timeout(60_000),
      } as RequestInit);

      res.writeHead(upstream.status, downstreamHeaders(upstream.headers));
      if (upstream.body && req.method !== 'HEAD') {
        Readable.fromWeb(upstream.body as never).pipe(res);
      } else {
        res.end();
      }
    } catch (error) {
      console.error(`❌ Proxy ${req.method} ${req.url} failed:`, error instanceof Error ? error.message : error);
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Bad Gateway', message: 'Upstream unavailable' }));
      } else {
        res.destroy();
      }
    }
  });

  await new Promise<void>((resolve) => server.listen(port, '0.0.0.0', resolve));
  console.log(`🔀 Proxy mode: forwarding port ${port} to ${origin}`);
  return server;
}
