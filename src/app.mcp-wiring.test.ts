/**
 * App-level wiring of the remote MCP pieces: MCP_ENABLED off hides the OAuth server, internal
 * self-calls skip the rate limit, MCP tokens get their own bucket size.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFixtureHousehold, testPrisma } from './test-support/db.js';

process.env.MCP_ENABLED = 'false';
process.env.RATE_LIMIT_MAX = '2';
process.env.MCP_RATE_LIMIT_MAX = '4';
process.env.AUTH_MODE = 'local';
process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-for-hs256-signing';

const { buildApp } = await import('./app.js');
const { INTERNAL_CALL_HEADER, INTERNAL_CALL_SECRET } = await import('./shared/http/internal-call.js');
const { generateToken, hashToken } = await import('./modules/oauth/oauth-crypto.js');

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

test('with MCP_ENABLED off, no OAuth route or discovery document exists', async () => {
  const app = await buildApp();
  try {
    for (const [method, url] of [
      ['GET', '/.well-known/oauth-authorization-server'],
      ['GET', '/.well-known/oauth-protected-resource'],
      ['POST', '/oauth/register'],
      ['POST', '/oauth/token'],
      ['GET', '/oauth/connections'],
    ] as const) {
      assert.equal((await app.inject({ method, url, headers: { [INTERNAL_CALL_HEADER]: INTERNAL_CALL_SECRET } })).statusCode, 404, url);
    }
  } finally {
    await app.close();
  }
});

test('internal self-calls are not rate limited; outside calls are', async () => {
  const app = await buildApp();
  try {
    for (let i = 0; i < 4; i++) {
      const res = await app.inject({ method: 'GET', url: '/', headers: { [INTERNAL_CALL_HEADER]: INTERNAL_CALL_SECRET } });
      assert.equal(res.statusCode, 200);
    }
    const forged = { [INTERNAL_CALL_HEADER]: 'x'.repeat(INTERNAL_CALL_SECRET.length) };
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await app.inject({ method: 'GET', url: '/', headers: forged })).statusCode);
    assert.deepEqual(codes, [200, 200, 429]);
  } finally {
    await app.close();
  }
});

test('an MCP token gets MCP_RATE_LIMIT_MAX in its own bucket', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('mcp-ratelimit');
  const client = await prisma.oAuthClient.create({ data: { id: `rl-${Math.random().toString(36).slice(2)}`, name: 'C', redirectUris: [] } });
  const app = await buildApp();
  try {
    const grant = await prisma.oAuthGrant.create({ data: { userId: f.user.id, clientId: client.id, scope: 'read' } });
    const token = generateToken('rmcp_at_');
    await prisma.oAuthToken.create({
      data: { tokenHash: hashToken(token), grantId: grant.id, kind: 'ACCESS', scope: 'read', expiresAt: new Date(Date.now() + 60_000) },
    });
    const codes = [];
    for (let i = 0; i < 5; i++) {
      codes.push((await app.inject({ method: 'GET', url: '/users/me', headers: { authorization: `Bearer ${token}` } })).statusCode);
    }
    assert.deepEqual(codes, [200, 200, 200, 200, 429]);
  } finally {
    await app.close();
    await f.cleanup();
    await prisma.oAuthClient.delete({ where: { id: client.id } }).catch(() => undefined);
  }
});
