import type { FastifyInstance, FastifyRequest } from 'fastify';
import { INTERNAL_CALL_HEADER, INTERNAL_CALL_SECRET } from '../../shared/http/internal-call.js';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type QueryValue = string | number | boolean | null | undefined;

export interface ApiCallOptions {
  query?: Record<string, QueryValue>;
  body?: unknown;
}

/** What the tools use to reach the REST API (bound to the current /mcp request). */
export type ApiFn = (method: HttpMethod, path: string, options?: ApiCallOptions) => Promise<any>;

/** Non-2xx answer of an internal API call. The message matches the old local MCP client. */
export class ApiCallError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'ApiCallError';
  }
}

function buildUrl(path: string, query?: Record<string, QueryValue>): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

/**
 * Calls a REST route of this same backend with app.inject(), as the user of the /mcp request:
 * same Authorization header (the MCP access token), X-Client-Platform: mcp, and the internal-call
 * header so the call skips the rate limit (the outer /mcp request already counted).
 */
export async function callApi(
  app: FastifyInstance,
  request: Pick<FastifyRequest, 'headers'>,
  method: HttpMethod,
  path: string,
  { query, body }: ApiCallOptions = {}
): Promise<any> {
  const headers: Record<string, string> = {
    'x-client-platform': 'mcp',
    [INTERNAL_CALL_HEADER]: INTERNAL_CALL_SECRET,
  };
  if (request.headers.authorization) headers.authorization = request.headers.authorization;
  if (body !== undefined) headers['content-type'] = 'application/json';

  const res = await app.inject({
    method,
    url: buildUrl(path, query),
    headers,
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });

  const text = res.body;
  let json: any;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (res.statusCode < 200 || res.statusCode >= 300) {
    const e = json?.error;
    const msg = typeof e === 'string' ? e : e?.message || json?.message || text;
    const details = e?.details ? ` ${JSON.stringify(e.details)}` : '';
    throw new ApiCallError(`${method} ${path} → ${res.statusCode}: ${msg}${details}`, res.statusCode);
  }
  return json;
}

/**
 * Internal calls allowed per /mcp request. Internal calls skip the rate limit, so without a cap
 * one rate-limited POST could fan out into thousands of API requests. The heaviest tool
 * (recta_match_statement over 5000 transactions) needs about 50.
 */
export const MAX_INTERNAL_CALLS_PER_REQUEST = 120;

/** The /mcp request used up its internal call budget, or its client went away. */
export class ApiBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApiBudgetError';
  }
}

/**
 * callApi bound to one app + request, in the shape the tools expect. Stops (throws) once the
 * request used MAX_INTERNAL_CALLS_PER_REQUEST calls or its client disconnected, so abandoned or
 * oversized work does not keep hitting the API.
 */
export function bindApi(
  app: FastifyInstance,
  request: Pick<FastifyRequest, 'headers'> & { raw?: { socket?: { destroyed?: boolean } | null } },
  maxCalls: number = MAX_INTERNAL_CALLS_PER_REQUEST
): ApiFn {
  let calls = 0;
  return (method, path, options) => {
    if (request.raw?.socket?.destroyed) {
      return Promise.reject(new ApiBudgetError('Cliente desconectou; operação interrompida.'));
    }
    if (++calls > maxCalls) {
      return Promise.reject(new ApiBudgetError(
        `Limite de ${maxCalls} consultas internas por chamada atingido. Divida o pedido em partes menores (menos itens ou um período mais curto).`
      ));
    }
    return callApi(app, request, method, path, options);
  };
}
