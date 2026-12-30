import type { FastifyInstance } from 'fastify';

/**
 * Request logging that stays quiet on the happy path.
 *
 * Fastify's built-in request logging writes two lines per request ("incoming request" and
 * "request completed"). Here only failed (4xx/5xx) or slow requests get a line, and a compact
 * traffic summary is logged every few minutes so deploys can still be checked from the logs
 * (how many 2xx/4xx/5xx the app served) without one line per request.
 */

/**
 * Pino redact paths for the app logger: credentials and tokens must never reach
 * the logs, including nested inside error/request objects.
 */
export const LOG_REDACT_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'headers.authorization',
  'headers.cookie',
  'authorization',
  'cookie',
  'password',
  'passwordHash',
  'token',
  'accessToken',
  'refreshToken',
  '*.password',
  '*.passwordHash',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.authorization',
];

/** Requests slower than this are logged even when they succeed. */
export const SLOW_REQUEST_MS = 500;

/** How often the traffic summary line is written (only when there was traffic). */
const SUMMARY_INTERVAL_MS = 5 * 60 * 1000;

export function shouldLogRequest(statusCode: number, durationMs: number): boolean {
  return statusCode >= 400 || durationMs > SLOW_REQUEST_MS;
}

/** Path only: query strings can carry search terms or emails and are never logged. */
export function pathWithoutQuery(url: string): string {
  const q = url.indexOf('?');
  return q === -1 ? url : url.slice(0, q);
}

export type StatusClass = '2xx' | '3xx' | '4xx' | '5xx';

export function statusClass(statusCode: number): StatusClass {
  if (statusCode >= 500) return '5xx';
  if (statusCode >= 400) return '4xx';
  if (statusCode >= 300) return '3xx';
  return '2xx';
}

export function registerRequestLogging(app: FastifyInstance): void {
  let counts: Record<StatusClass, number> = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 };

  app.addHook('onResponse', async (request, reply) => {
    const statusCode = reply.statusCode;
    // The health check is polled by the platform; keep it out of the counts.
    const path = pathWithoutQuery(request.url);
    if (path === '/health') return;

    counts[statusClass(statusCode)] += 1;

    const durationMs = Math.round(reply.elapsedTime);
    if (!shouldLogRequest(statusCode, durationMs)) return;

    const line = { method: request.method, url: path, statusCode, durationMs };
    if (statusCode >= 500) request.log.error(line, 'request failed');
    else if (statusCode >= 400) request.log.info(line, 'request rejected');
    else request.log.warn(line, 'slow request');
  });

  const timer = setInterval(() => {
    const total = counts['2xx'] + counts['3xx'] + counts['4xx'] + counts['5xx'];
    if (total === 0) return;
    app.log.info({ requests: counts }, 'http summary (last 5 min)');
    counts = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 };
  }, SUMMARY_INTERVAL_MS);
  timer.unref();
  app.addHook('onClose', async () => clearInterval(timer));
}
