import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance, FastifyRequest } from 'fastify';

// Local auth mode so the real authMiddleware never touches Firebase.
process.env.AUTH_MODE = 'local';
process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-for-hs256-signing';
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'postgresql://user:pass@localhost:5432/test';

const { default: Fastify } = await import('fastify');
const { default: compress } = await import('@fastify/compress');
const { default: helmet } = await import('@fastify/helmet');
const { default: cors } = await import('@fastify/cors');
const { mcpRoutes } = await import('./index.js');
const { isInternalCall } = await import('../../shared/http/internal-call.js');
const { signJwt } = await import('../../shared/auth/local-auth.js');
const { errorHandler } = await import('../../shared/errors/error-handler.js');

const PUBLIC = 'https://api.example.test';
const RESOURCE_METADATA = `resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource"`;
const MCP_TOKEN = 'rmcp_at_test-token';

/** Fake of the MCP branch of authMiddleware: rmcp_at_test-token is a read+write grant. */
async function fakeAuth(request: FastifyRequest) {
  if (request.headers.authorization === `Bearer ${MCP_TOKEN}`) {
    request.authUser = { uid: 'firebase-uid', email: 'user@example.test', emailVerified: true };
    request.authKind = 'mcp';
    request.mcpScopes = ['read', 'write'];
    request.mcpGrantId = 'grant-1';
    return;
  }
  if (request.headers.authorization === 'Bearer rmcp_at_readonly') {
    request.authUser = { uid: 'firebase-uid', email: 'user@example.test', emailVerified: true };
    request.authKind = 'mcp';
    request.mcpScopes = ['read'];
    request.mcpGrantId = 'grant-2';
    return;
  }
  if (request.headers.authorization === 'Bearer app-session') {
    request.authUser = { uid: 'firebase-uid', email: 'user@example.test', emailVerified: true };
    request.authKind = 'user';
    return;
  }
  throw Object.assign(new Error('Invalid token'), { statusCode: 401 });
}

const seen: { authorization?: string; platform?: string; internal: boolean }[] = [];

async function buildTestApp(opts: { realAuth?: boolean } = {}) {
  const app = Fastify({ logger: false });
  // Same global plugins as app.ts, to prove they do not break the hijacked response.
  await app.register(compress, { global: true, threshold: 0, encodings: ['br', 'gzip'] });
  await app.register(cors, { origin: true });
  await app.register(helmet);
  app.setErrorHandler(errorHandler);
  // Stub REST routes the tools reach through app.inject().
  app.get('/users/me', async (request) => {
    seen.push({
      authorization: request.headers.authorization,
      platform: request.headers['x-client-platform'] as string,
      internal: isInternalCall(request),
    });
    return { success: true, data: { id: 'u1', email: 'user@example.test', displayName: 'User', isPremium: true, other: 'x' } };
  });
  app.delete('/transactions/:id', async (_request, reply) =>
    reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Transaction not found', details: { id: ['missing'] } } }));
  await app.register(mcpRoutes, { publicApiUrl: PUBLIC, ...(opts.realAuth ? {} : { authenticate: fakeAuth }) });
  return app;
}

let app: FastifyInstance;
let base: string;
before(async () => {
  app = await buildTestApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});
after(async () => { await app.close(); });

const rpc = (body: unknown, token = MCP_TOKEN) =>
  fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'accept-encoding': 'gzip, br',
      origin: 'https://claude.ai',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

test('POST /mcp without a token: 401 with the resource metadata challenge', async () => {
  const res = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, '');
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('www-authenticate'), `Bearer ${RESOURCE_METADATA}`);
});

test('POST /mcp with an invalid token or an app session token: 401 invalid_token', async () => {
  for (const token of ['garbage', 'app-session']) {
    const res = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, token);
    assert.equal(res.status, 401, token);
    assert.equal(res.headers.get('www-authenticate'), `Bearer ${RESOURCE_METADATA}, error="invalid_token"`);
  }
});

test('default authMiddleware: no token and bad token both get the challenge', async () => {
  const real = await buildTestApp({ realAuth: true });
  try {
    const none = await real.inject({ method: 'POST', url: '/mcp', payload: {} });
    assert.equal(none.statusCode, 401);
    assert.equal(none.headers['www-authenticate'], `Bearer ${RESOURCE_METADATA}`);
    const bad = await real.inject({ method: 'POST', url: '/mcp', headers: { authorization: 'Bearer nope' }, payload: {} });
    assert.equal(bad.statusCode, 401);
    assert.equal(bad.headers['www-authenticate'], `Bearer ${RESOURCE_METADATA}, error="invalid_token"`);
    // A valid app session token (not an MCP grant) is refused too.
    const session = signJwt({ sub: 'uid', email: 'a@b.c', email_verified: true }, process.env.AUTH_JWT_SECRET as string, 600);
    const user = await real.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${session}` }, payload: {} });
    assert.equal(user.statusCode, 401);
    assert.match(String(user.headers['www-authenticate']), /error="invalid_token"/);
  } finally {
    await real.close();
  }
});

test('GET and DELETE /mcp: 405 with Allow: POST', async () => {
  for (const method of ['GET', 'DELETE']) {
    const res = await fetch(`${base}/mcp`, { method, headers: { authorization: `Bearer ${MCP_TOKEN}` } });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get('allow'), 'POST');
  }
});

test('initialize, tools/list and tools/call round trip over HTTP', async () => {
  const init = await rpc({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
  });
  assert.equal(init.status, 200);
  assert.match(init.headers.get('content-type') ?? '', /application\/json/);
  assert.equal(init.headers.get('content-encoding'), null, 'compress must not touch the hijacked response');
  assert.equal(init.headers.get('mcp-session-id'), null, 'stateless');
  assert.equal(init.headers.get('access-control-allow-origin'), 'https://claude.ai', 'CORS headers are carried over');
  assert.ok(init.headers.get('x-content-type-options'), 'helmet headers still present');
  const initBody = await init.json();
  assert.equal(initBody.result.serverInfo.name, 'recta');
  assert.match(initBody.result.instructions, /recta_match_statement/);

  const initialized = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(initialized.status, 202);

  const list = await (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  const names = list.result.tools.map((t: { name: string }) => t.name);
  assert.ok(names.includes('recta_whoami'));
  assert.ok(names.includes('recta_create_transactions'));

  const readOnly = await (await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, 'rmcp_at_readonly')).json();
  const roNames = readOnly.result.tools.map((t: { name: string }) => t.name);
  assert.ok(roNames.includes('recta_whoami'));
  assert.ok(!roNames.includes('recta_create_transactions'));

  seen.length = 0;
  const call = await (await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'recta_whoami', arguments: {} } })).json();
  assert.equal(call.result.isError, undefined);
  assert.deepEqual(JSON.parse(call.result.content[0].text), {
    id: 'u1', email: 'user@example.test', displayName: 'User', isPremium: true,
  });
  assert.deepEqual(seen, [{ authorization: `Bearer ${MCP_TOKEN}`, platform: 'mcp', internal: true }]);

  // API errors come back as tool errors with the message and details of the REST answer.
  const del = await (await rpc({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'recta_delete_transaction', arguments: { transactionId: '44444444-4444-4444-8444-444444444444' } },
  })).json();
  assert.equal(del.result.isError, true);
  assert.equal(
    del.result.content[0].text,
    'DELETE /transactions/44444444-4444-4444-8444-444444444444 → 404: Transaction not found {"id":["missing"]}'
  );
});

test('JSON-RPC batches are refused: one message per POST', async () => {
  const call = { jsonrpc: '2.0', method: 'tools/call', params: { name: 'recta_whoami', arguments: {} } };
  seen.length = 0;
  const res = await rpc([{ ...call, id: 1 }, { ...call, id: 2 }]);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, -32600);
  assert.equal(seen.length, 0, 'no tool ran');
});
