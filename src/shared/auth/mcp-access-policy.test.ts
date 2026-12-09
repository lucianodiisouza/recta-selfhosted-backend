import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MCP_BLOCKED_ROUTES,
  isMethodAllowedForScopes,
  isRouteBlockedForMcp,
} from './mcp-access-policy.js';

process.env.MCP_ENABLED = 'true';
process.env.DATABASE_URL ??= 'postgresql://user:pass@localhost:5432/test';

test('MCP tokens are kept out of OAuth, auth, account and household membership routes', () => {
  for (const [method, url] of [
    ['GET', '/oauth/connections'],
    ['DELETE', '/oauth/connections/:id'],
    ['POST', '/oauth/authorize'],
    ['POST', '/oauth/token'],
    ['GET', '/auth/me'],
    ['POST', '/auth/login'],
    ['DELETE', '/users/me'],
    ['POST', '/users/me/reset'],
    ['POST', '/households/:householdId/leave'],
    ['POST', '/households/:householdId/invite'],
    ['POST', '/households/join/:code'],
    ['GET', '/households/join/:code'],
    ['HEAD', '/households/invites/pending'],
    ['DELETE', '/households/:householdId/members/:memberId'],
    ['DELETE', '/households/:householdId'],
  ]) {
    assert.equal(isRouteBlockedForMcp(method, url), true, `${method} ${url}`);
  }
  for (const [method, url] of [
    ['GET', '/users/me'],
    ['GET', '/households'],
    ['GET', '/households/:householdId'],
    ['GET', '/households/:householdId/members'],
    ['POST', '/transactions'],
    ['GET', '/accounts'],
    ['POST', '/mcp'],
    ['GET', '/oauthx'],
    ['GET', undefined],
  ] as const) {
    assert.equal(isRouteBlockedForMcp(method, url), false, `${method} ${url}`);
  }
});

test('read scope only reads, except the MCP endpoint itself; write does everything', () => {
  assert.equal(isMethodAllowedForScopes('GET', '/transactions', ['read']), true);
  assert.equal(isMethodAllowedForScopes('HEAD', '/transactions', ['read']), true);
  for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.equal(isMethodAllowedForScopes(m, '/transactions', ['read']), false, m);
    assert.equal(isMethodAllowedForScopes(m, '/transactions', ['read', 'write']), true, m);
  }
  assert.equal(isMethodAllowedForScopes('POST', '/mcp', ['read']), true);
  assert.equal(isMethodAllowedForScopes('POST', undefined, ['read']), false);
});

test('every blocked route exists in the app (the list does not rot)', async () => {
  const { buildApp } = await import('../../app.js');
  const app = await buildApp();
  try {
    await app.ready();
    const missing = MCP_BLOCKED_ROUTES.filter((r) => !app.hasRoute({ method: r.method === '*' ? 'GET' : r.method, url: r.url }));
    assert.deepEqual(missing, []);
    assert.equal(app.hasRoute({ method: 'GET', url: '/oauth/connections' }), true);
  } finally {
    await app.close();
  }
});
