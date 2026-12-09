/**
 * End-to-end OAuth flow for remote MCP connections against a real database:
 * register -> consent (user session) -> token -> API call with the MCP token -> refresh ->
 * reuse detection -> revocation -> connections list/delete. Skipped without TEST_DATABASE_URL.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFixtureHousehold, testPrisma } from '../../test-support/db.js';

process.env.AUTH_MODE = 'local';
process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-for-hs256-signing';
process.env.MCP_ENABLED = 'true';
process.env.PUBLIC_API_URL = 'https://api.example.test';
process.env.PUBLIC_WEB_URL = 'https://www.example.test';

const { buildApp } = await import('../../app.js');
const { signJwt } = await import('../../shared/auth/local-auth.js');
const { s256Challenge } = await import('./oauth-crypto.js');
const { cleanupExpiredOAuthRecords } = await import('./oauth-cleanup.js');

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

const session = (user: { firebaseUid: string; email: string }) => ({
  authorization: `Bearer ${signJwt({ sub: user.firebaseUid, email: user.email, email_verified: true }, process.env.AUTH_JWT_SECRET as string, 600)}`,
});
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

const REDIRECT = 'https://client.example.test/callback';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CHALLENGE = s256Challenge(VERIFIER);

test('metadata documents point at the configured public URLs', dbTest, async () => {
  const app = await buildApp();
  try {
    const as = await app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' });
    assert.equal(as.statusCode, 200);
    const meta = as.json();
    assert.equal(meta.issuer, 'https://api.example.test');
    assert.equal(meta.authorization_endpoint, 'https://api.example.test/oauth/authorize');

    // The advertised endpoint hands the browser to the web consent page, query untouched.
    const qs = 'response_type=code&client_id=rmcp_c_x&redirect_uri=http%3A%2F%2F127.0.0.1%3A5000%2Fcb&state=a%26b';
    const hop = await app.inject({ method: 'GET', url: `/oauth/authorize?${qs}` });
    assert.equal(hop.statusCode, 302);
    assert.equal(hop.headers.location, `https://www.example.test/oauth/authorize?${qs}`);
    assert.equal(meta.token_endpoint, 'https://api.example.test/oauth/token');
    assert.equal(meta.registration_endpoint, 'https://api.example.test/oauth/register');
    assert.equal(meta.revocation_endpoint, 'https://api.example.test/oauth/revoke');
    assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);
    assert.deepEqual(meta.token_endpoint_auth_methods_supported, ['none']);

    for (const url of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const pr = await app.inject({ method: 'GET', url });
      assert.equal(pr.statusCode, 200);
      assert.equal(pr.json().resource, 'https://api.example.test/mcp');
      assert.deepEqual(pr.json().authorization_servers, ['https://api.example.test']);
    }

    // Any origin, no credentials, on the public endpoints
    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/oauth/token',
      headers: { origin: 'https://inspector.example', 'access-control-request-method': 'POST' },
    });
    assert.equal(preflight.statusCode, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], '*');
    assert.equal(preflight.headers['access-control-allow-credentials'], undefined);
    const discovery = await app.inject({
      method: 'GET', url: '/.well-known/oauth-authorization-server', headers: { origin: 'https://inspector.example' },
    });
    assert.equal(discovery.headers['access-control-allow-origin'], '*');
    // The consent API keeps the app's rules (reflected origin with credentials)
    const consent = await app.inject({
      method: 'OPTIONS',
      url: '/oauth/authorize',
      headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'POST' },
    });
    assert.equal(consent.headers['access-control-allow-origin'], 'http://localhost:5173');
    assert.equal(consent.headers['access-control-allow-credentials'], 'true');
  } finally {
    await app.close();
  }
});

test('full OAuth flow, MCP token auth, rotation, reuse detection and revocation', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('oauth-flow');
  const other = await createFixtureHousehold('oauth-other');
  const app = await buildApp();
  let clientId = '';
  try {
    // ---- Registration
    const badReg = await app.inject({
      method: 'POST', url: '/oauth/register', payload: { client_name: 'Evil', redirect_uris: ['http://evil.example/cb'] },
    });
    assert.equal(badReg.statusCode, 400);
    assert.equal(badReg.json().error, 'invalid_redirect_uri');
    const longName = await app.inject({
      method: 'POST', url: '/oauth/register', payload: { client_name: 'x'.repeat(101), redirect_uris: [REDIRECT] },
    });
    assert.equal(longName.json().error, 'invalid_client_metadata');

    const reg = await app.inject({
      // Bidi override + NUL are stripped: the consent page must show what the bytes really say.
      method: 'POST', url: '/oauth/register', payload: { client_name: 'Cla\u202Eude\u0000', redirect_uris: [REDIRECT, 'http://127.0.0.1:3333/cb'] },
    });
    assert.equal(reg.statusCode, 201, reg.body);
    clientId = reg.json().client_id;
    assert.equal(reg.json().token_endpoint_auth_method, 'none');
    assert.equal(reg.json().client_name, 'Claude');

    // ---- Consent info
    const info = await app.inject({
      method: 'GET',
      url: `/oauth/authorize/info?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(REDIRECT)}`,
      headers: session(f.user),
    });
    assert.equal(info.statusCode, 200, info.body);
    assert.deepEqual(info.json().data, {
      client: { id: clientId, name: 'Claude', logoUri: null },
      redirectHost: 'client.example.test',
      scopes: ['read', 'write'],
    });
    const infoErr = async (qs: string) =>
      (await app.inject({ method: 'GET', url: `/oauth/authorize/info?${qs}`, headers: session(f.user) })).json().error.code;
    assert.equal(await infoErr(`client_id=nope&redirect_uri=${encodeURIComponent(REDIRECT)}`), 'invalid_client');
    assert.equal(await infoErr(`client_id=${clientId}&redirect_uri=${encodeURIComponent('https://other.example/cb')}`), 'invalid_redirect_uri');
    assert.equal(await infoErr(`client_id=${clientId}&redirect_uri=${encodeURIComponent(REDIRECT)}&scope=admin`), 'invalid_scope');
    const noSession = await app.inject({ method: 'GET', url: `/oauth/authorize/info?client_id=${clientId}` });
    assert.equal(noSession.statusCode, 401);

    // ---- Authorize
    const authorize = async (user: typeof f.user, extra: Record<string, unknown> = {}) =>
      app.inject({
        method: 'POST',
        url: '/oauth/authorize',
        headers: session(user),
        payload: {
          client_id: clientId, redirect_uri: REDIRECT, code_challenge: CHALLENGE, code_challenge_method: 'S256',
          state: 'st4te', resource: 'https://api.example.test/mcp', decision: 'allow', ...extra,
        },
      });
    const codeOf = async (user: typeof f.user, extra: Record<string, unknown> = {}) => {
      const res = await authorize(user, extra);
      assert.equal(res.statusCode, 200, res.body);
      const url = new URL(res.json().data.redirectTo);
      assert.equal(url.origin + url.pathname, REDIRECT);
      assert.equal(url.searchParams.get('state'), 'st4te');
      return url.searchParams.get('code') as string;
    };

    const denied = await authorize(f.user, { decision: 'deny' });
    const deniedUrl = new URL(denied.json().data.redirectTo);
    assert.equal(deniedUrl.searchParams.get('error'), 'access_denied');
    assert.equal(deniedUrl.searchParams.get('code'), null);
    assert.equal((await authorize(f.user, { resource: 'https://elsewhere/mcp' })).json().error.code, 'invalid_request');
    assert.equal((await authorize(f.user, { code_challenge_method: 'plain' })).json().error.code, 'invalid_request');
    assert.equal((await authorize(f.user, { redirect_uri: 'https://other.example/cb' })).json().error.code, 'invalid_redirect_uri');

    const token = (payload: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url: '/oauth/token',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams(payload).toString(),
      });

    const code1 = await codeOf(f.user);
    const wrongPkce = await token({
      grant_type: 'authorization_code', code: code1, redirect_uri: REDIRECT, client_id: clientId, code_verifier: 'x'.repeat(43),
    });
    assert.equal(wrongPkce.statusCode, 400);
    assert.equal(wrongPkce.json().error, 'invalid_grant');
    const wrongRedirect = await token({
      grant_type: 'authorization_code', code: code1, redirect_uri: 'http://127.0.0.1:3333/cb', client_id: clientId, code_verifier: VERIFIER,
    });
    assert.equal(wrongRedirect.json().error, 'invalid_grant');
    const unknownClient = await token({
      grant_type: 'authorization_code', code: code1, redirect_uri: REDIRECT, client_id: 'nope', code_verifier: VERIFIER,
    });
    assert.equal(unknownClient.statusCode, 401);
    assert.equal(unknownClient.json().error, 'invalid_client');
    assert.equal((await token({ grant_type: 'password' })).json().error, 'unsupported_grant_type');

    const exchanged = await token({
      grant_type: 'authorization_code', code: code1, redirect_uri: REDIRECT, client_id: clientId, code_verifier: VERIFIER,
    });
    assert.equal(exchanged.statusCode, 200, exchanged.body);
    assert.equal(exchanged.headers['cache-control'], 'no-store');
    const t1 = exchanged.json();
    assert.match(t1.access_token, /^rmcp_at_/);
    assert.match(t1.refresh_token, /^rmcp_rt_/);
    assert.equal(t1.token_type, 'Bearer');
    assert.equal(t1.expires_in, 3600);
    assert.equal(t1.scope, 'read write');

    // ---- The access token works on the API as the user
    const me = await app.inject({ method: 'GET', url: '/users/me', headers: bearer(t1.access_token) });
    assert.equal(me.statusCode, 200, me.body);
    assert.equal(me.json().data.email, f.user.email);
    const households = await app.inject({ method: 'GET', url: '/households', headers: bearer(t1.access_token) });
    assert.equal(households.json().data[0].id, f.household.id);
    // Member list without emails for MCP tokens; the app session still gets them.
    const members = await app.inject({ method: 'GET', url: `/households/${f.household.id}/members`, headers: bearer(t1.access_token) });
    assert.equal(members.statusCode, 200, members.body);
    assert.ok(members.json().data.length > 0);
    assert.ok(members.json().data.every((m: { user: Record<string, unknown> }) => !('email' in m.user)));
    const membersApp = await app.inject({ method: 'GET', url: `/households/${f.household.id}/members`, headers: session(f.user) });
    assert.equal(membersApp.json().data[0].user.email, f.user.email);
    // ...but not on the blocklist, nor for managing connections
    for (const [method, url] of [
      ['GET', '/oauth/connections'], ['DELETE', '/users/me'], ['POST', '/users/me/reset'], ['GET', '/auth/me'],
      ['POST', `/households/${f.household.id}/leave`], ['POST', `/households/${f.household.id}/join-codes`],
    ] as const) {
      const res = await app.inject({ method, url, headers: bearer(t1.access_token), payload: method === 'GET' ? undefined : {} });
      assert.equal(res.statusCode, 403, `${method} ${url}: ${res.body}`);
      assert.equal(res.json().error.code, 'insufficient_scope');
    }
    const bogus = await app.inject({ method: 'GET', url: '/users/me', headers: bearer('rmcp_at_bogus') });
    assert.equal(bogus.statusCode, 401);

    // ---- A used code replayed without the PKCE verifier (e.g. read from a log) changes nothing
    const outsider = await token({
      grant_type: 'authorization_code', code: code1, redirect_uri: REDIRECT, client_id: clientId, code_verifier: 'x'.repeat(43),
    });
    assert.equal(outsider.json().error, 'invalid_grant');
    assert.equal((await app.inject({ method: 'GET', url: '/users/me', headers: bearer(t1.access_token) })).statusCode, 200);

    // ---- Code reuse revokes what the code issued
    const replay = await token({
      grant_type: 'authorization_code', code: code1, redirect_uri: REDIRECT, client_id: clientId, code_verifier: VERIFIER,
    });
    assert.equal(replay.json().error, 'invalid_grant');
    assert.equal((await app.inject({ method: 'GET', url: '/users/me', headers: bearer(t1.access_token) })).statusCode, 401);
    assert.equal((await token({ grant_type: 'refresh_token', refresh_token: t1.refresh_token, client_id: clientId })).json().error, 'invalid_grant');

    // ---- Read-only connection: the same grant is reused with the narrower scope
    const code2 = await codeOf(f.user, { scope: 'read' });
    const t2 = (await token({
      grant_type: 'authorization_code', code: code2, redirect_uri: REDIRECT, client_id: clientId, code_verifier: VERIFIER,
    })).json();
    assert.equal(t2.scope, 'read');
    // Re-approving cut the tokens issued before (a downgrade to read-only must really downgrade).
    const code2b = await codeOf(f.user, { scope: 'read' });
    const t2b = (await token({
      grant_type: 'authorization_code', code: code2b, redirect_uri: REDIRECT, client_id: clientId, code_verifier: VERIFIER,
    })).json();
    assert.equal((await app.inject({ method: 'GET', url: '/users/me', headers: bearer(t2.access_token) })).statusCode, 401);
    assert.equal((await token({ grant_type: 'refresh_token', refresh_token: t2.refresh_token, client_id: clientId })).json().error, 'invalid_grant');
    Object.assign(t2, t2b);
    const write = await app.inject({ method: 'POST', url: '/categories', headers: bearer(t2.access_token), payload: {} });
    assert.equal(write.statusCode, 403);
    assert.equal(write.json().error.code, 'insufficient_scope');
    assert.equal((await app.inject({ method: 'GET', url: '/users/me', headers: bearer(t2.access_token) })).statusCode, 200);
    assert.equal(await prisma.oAuthGrant.count({ where: { userId: f.user.id } }), 1);
    const grantOf = await prisma.oAuthGrant.findFirstOrThrow({ where: { userId: f.user.id } });

    // ---- Refresh rotation, then reuse of the rotated token kills the connection
    const refreshed = await token({ grant_type: 'refresh_token', refresh_token: t2.refresh_token, client_id: clientId });
    assert.equal(refreshed.statusCode, 200, refreshed.body);
    const t3 = refreshed.json();
    assert.notEqual(t3.refresh_token, t2.refresh_token);
    assert.equal(t3.scope, 'read');
    assert.equal((await token({ grant_type: 'refresh_token', refresh_token: t3.refresh_token, scope: 'read write' })).json().error, 'invalid_scope');
    assert.equal((await app.inject({ method: 'GET', url: '/users/me', headers: bearer(t3.access_token) })).statusCode, 200);
    // Within the grace window (a client retrying), the old token is refused but the connection lives.
    const retry = await token({ grant_type: 'refresh_token', refresh_token: t2.refresh_token, client_id: clientId });
    assert.equal(retry.json().error, 'invalid_grant');
    assert.equal((await app.inject({ method: 'GET', url: '/users/me', headers: bearer(t3.access_token) })).statusCode, 200);
    // Past the grace window, reuse means a copy leaked: the whole connection dies.
    await prisma.oAuthToken.updateMany({
      where: { grantId: grantOf.id, kind: 'REFRESH', replacedById: { not: null } },
      data: { revokedAt: new Date(Date.now() - 60_000) },
    });
    const reuse = await token({ grant_type: 'refresh_token', refresh_token: t2.refresh_token, client_id: clientId });
    assert.equal(reuse.json().error, 'invalid_grant');
    assert.equal((await app.inject({ method: 'GET', url: '/users/me', headers: bearer(t3.access_token) })).statusCode, 401);
    assert.equal((await token({ grant_type: 'refresh_token', refresh_token: t3.refresh_token })).json().error, 'invalid_grant');
    // The connection records why it ended.
    assert.equal((await prisma.oAuthGrant.findUniqueOrThrow({ where: { id: grantOf.id } })).revokedReason, 'refresh_token_reuse');

    // ---- Revocation endpoint (RFC 7009): access token alone, then refresh ends the connection
    const code4 = await codeOf(f.user);
    const t4 = (await token({
      grant_type: 'authorization_code', code: code4, redirect_uri: REDIRECT, client_id: clientId, code_verifier: VERIFIER,
    })).json();
    const t4b = (await token({ grant_type: 'refresh_token', refresh_token: t4.refresh_token })).json();
    assert.equal((await app.inject({ method: 'GET', url: '/users/me', headers: bearer(t4b.access_token) })).statusCode, 200);
    const revoke = (payload: Record<string, string>) =>
      app.inject({
        method: 'POST', url: '/oauth/revoke', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams(payload).toString(),
      });
    assert.equal((await revoke({ token: t4b.access_token })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/users/me', headers: bearer(t4b.access_token) })).statusCode, 401);
    assert.equal((await revoke({ token: 'unknown' })).statusCode, 200);
    assert.equal((await revoke({ token: t4b.refresh_token })).statusCode, 200);
    assert.equal((await token({ grant_type: 'refresh_token', refresh_token: t4b.refresh_token })).json().error, 'invalid_grant');
    const latestGrant = await prisma.oAuthGrant.findFirstOrThrow({ where: { userId: f.user.id }, orderBy: { createdAt: 'desc' } });
    assert.equal(latestGrant.revokedReason, 'client_revoke');

    // ---- Connections (Settings > Integrations)
    const empty = await app.inject({ method: 'GET', url: '/oauth/connections', headers: session(f.user) });
    assert.deepEqual(empty.json().data, []);

    const code5 = await codeOf(f.user, { scope: 'read' });
    const t5 = (await app.inject({
      method: 'POST', url: '/oauth/token',
      payload: { grant_type: 'authorization_code', code: code5, redirect_uri: REDIRECT, client_id: clientId, code_verifier: VERIFIER },
    })).json(); // JSON body works too
    assert.match(t5.access_token, /^rmcp_at_/);
    await app.inject({ method: 'GET', url: '/users/me', headers: bearer(t5.access_token) });

    const list = await app.inject({ method: 'GET', url: '/oauth/connections', headers: session(f.user) });
    assert.equal(list.statusCode, 200);
    const conns = list.json().data;
    assert.equal(conns.length, 1);
    assert.equal(conns[0].clientName, 'Claude');
    assert.equal(conns[0].clientLogoUri, null);
    assert.deepEqual(conns[0].scopes, ['read']);
    assert.equal(typeof conns[0].createdAt, 'string');
    assert.equal(typeof conns[0].lastUsedAt, 'string');

    const notMine = await app.inject({ method: 'DELETE', url: `/oauth/connections/${conns[0].id}`, headers: session(other.user) });
    assert.equal(notMine.statusCode, 404);
    assert.equal((await app.inject({ method: 'DELETE', url: '/oauth/connections/not-a-uuid', headers: session(f.user) })).statusCode, 404);
    const del = await app.inject({ method: 'DELETE', url: `/oauth/connections/${conns[0].id}`, headers: session(f.user) });
    assert.equal(del.statusCode, 204);
    assert.equal((await app.inject({ method: 'GET', url: '/users/me', headers: bearer(t5.access_token) })).statusCode, 401);
    assert.equal((await prisma.oAuthGrant.findUniqueOrThrow({ where: { id: conns[0].id } })).revokedReason, 'user_disconnect');
    assert.deepEqual((await app.inject({ method: 'GET', url: '/oauth/connections', headers: session(f.user) })).json().data, []);
    assert.equal((await app.inject({ method: 'DELETE', url: `/oauth/connections/${conns[0].id}`, headers: session(f.user) })).statusCode, 404);

    // ---- Expired code
    const code6 = await codeOf(f.user);
    await prisma.oAuthCode.updateMany({ where: { grant: { userId: f.user.id }, usedAt: null }, data: { expiresAt: new Date(Date.now() - 1000) } });
    assert.equal((await token({
      grant_type: 'authorization_code', code: code6, redirect_uri: REDIRECT, client_id: clientId, code_verifier: VERIFIER,
    })).json().error, 'invalid_grant');
  } finally {
    await app.close();
    await f.cleanup();
    await other.cleanup();
    if (clientId) await prisma.oAuthClient.delete({ where: { id: clientId } }).catch(() => undefined);
  }
});

test('cleanup removes expired codes and tokens expired or revoked over 30 days ago, nothing else', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('oauth-cleanup');
  const client = await prisma.oAuthClient.create({ data: { id: `cleanup-${Math.random().toString(36).slice(2)}`, name: 'C', redirectUris: [REDIRECT] } });
  try {
    const grant = await prisma.oAuthGrant.create({ data: { userId: f.user.id, clientId: client.id, scope: 'read' } });
    const now = new Date();
    const days = (n: number) => new Date(now.getTime() + n * 86_400_000);
    const mk = (label: string, expiresAt: Date, revokedAt: Date | null = null) =>
      prisma.oAuthToken.create({ data: { tokenHash: `${label}-${grant.id}`, grantId: grant.id, kind: 'REFRESH', scope: 'read', expiresAt, revokedAt } });
    await mk('live', days(10));
    await mk('recently-expired', days(-5));
    await mk('old-expired', days(-31));
    await mk('recently-revoked', days(10), days(-5));
    await mk('old-revoked', days(10), days(-31));
    await prisma.oAuthCode.create({ data: { codeHash: `old-${grant.id}`, grantId: grant.id, redirectUri: REDIRECT, codeChallenge: CHALLENGE, scope: 'read', expiresAt: days(-1) } });
    await prisma.oAuthCode.create({ data: { codeHash: `new-${grant.id}`, grantId: grant.id, redirectUri: REDIRECT, codeChallenge: CHALLENGE, scope: 'read', expiresAt: days(1) } });

    await cleanupExpiredOAuthRecords(now);

    const left = (await prisma.oAuthToken.findMany({ where: { grantId: grant.id } })).map((t) => t.tokenHash.split('-').slice(0, -5).join('-')).sort();
    assert.deepEqual(left, ['live', 'recently-expired', 'recently-revoked']);
    const codes = (await prisma.oAuthCode.findMany({ where: { grantId: grant.id } })).map((c) => c.codeHash.split('-')[0]);
    assert.deepEqual(codes, ['new']);
    assert.equal(await prisma.oAuthGrant.count({ where: { id: grant.id } }), 1);
  } finally {
    await f.cleanup();
    await prisma.oAuthClient.delete({ where: { id: client.id } }).catch(() => undefined);
  }
});

test('cleanup removes never-used clients after 7 days and connections revoked over 30 days ago', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('oauth-cleanup-clients');
  const now = new Date();
  const days = (n: number) => new Date(now.getTime() + n * 86_400_000);
  const id = (label: string) => `cleanup-${label}-${Math.random().toString(36).slice(2)}`;
  const mkClient = (label: string, createdAt: Date, lastUsedAt: Date | null = null) =>
    prisma.oAuthClient.create({ data: { id: id(label), name: label, redirectUris: [REDIRECT], createdAt, lastUsedAt } });
  const stale = await mkClient('stale', days(-8));
  const fresh = await mkClient('fresh', days(-2));
  const used = await mkClient('used', days(-30), days(-20));
  const withGrant = await mkClient('with-grant', days(-30));
  try {
    const live = await prisma.oAuthGrant.create({ data: { userId: f.user.id, clientId: withGrant.id, scope: 'read' } });
    const oldRevoked = await prisma.oAuthGrant.create({ data: { userId: f.user.id, clientId: used.id, scope: 'read', revokedAt: days(-31) } });
    const newRevoked = await prisma.oAuthGrant.create({ data: { userId: f.user.id, clientId: used.id, scope: 'read', revokedAt: days(-3) } });

    await cleanupExpiredOAuthRecords(now);

    const clients = (await prisma.oAuthClient.findMany({ where: { id: { in: [stale.id, fresh.id, used.id, withGrant.id] } } })).map((c) => c.name).sort();
    assert.deepEqual(clients, ['fresh', 'used', 'with-grant']);
    const grants = (await prisma.oAuthGrant.findMany({ where: { id: { in: [live.id, oldRevoked.id, newRevoked.id] } } })).map((g) => g.id).sort();
    assert.deepEqual(grants, [live.id, newRevoked.id].sort());
  } finally {
    await f.cleanup();
    await prisma.oAuthClient.deleteMany({ where: { id: { in: [stale.id, fresh.id, used.id, withGrant.id] } } });
  }
});
