import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isOriginAllowed, isPublicCorsPath } from './cors-origin.js';

const prod = { isProduction: true, allowedOrigins: 'https://partner.example.com' };

test('allows requests without an Origin', () => {
  assert.equal(isOriginAllowed(undefined, prod), true);
});

test('allows recta.app and its subdomains over https', () => {
  for (const origin of ['https://recta.app', 'https://www.recta.app', 'https://staging.recta.app']) {
    assert.equal(isOriginAllowed(origin, prod), true, origin);
  }
});

test('localhost is development-only, never trusted in production', () => {
  for (const origin of ['http://localhost:5173', 'http://localhost', 'http://127.0.0.1:3000']) {
    assert.equal(isOriginAllowed(origin, prod), false, origin);
    assert.equal(isOriginAllowed(origin, { isProduction: false }), true, origin);
  }
});

test('allows exact ALLOWED_ORIGINS entries', () => {
  assert.equal(isOriginAllowed('https://partner.example.com', prod), true);
  assert.equal(isOriginAllowed('https://partner.example.com.evil.com', prod), false);
});

test('rejects look-alike and unrelated origins in production', () => {
  for (const origin of [
    'https://recta.app.evil.com',
    'https://evilrecta.app',
    'https://notrecta.app',
    'http://www.recta.app',
    'http://localhost.evil.com',
    'https://127.0.0.1.evil.com',
    'https://evil.example.com',
    'null',
    'not a url',
  ]) {
    assert.equal(isOriginAllowed(origin, prod), false, origin);
  }
});

test('outside production is still restricted (no allow-all)', () => {
  assert.equal(isOriginAllowed('https://evil.example.com', { isProduction: false }), false);
  assert.equal(isOriginAllowed('https://www.recta.app', { isProduction: false }), true);
  assert.equal(
    isOriginAllowed('https://partner.example.com', {
      isProduction: false,
      allowedOrigins: 'https://partner.example.com',
    }),
    true
  );
});

test('public CORS paths: OAuth machine endpoints, discovery and /mcp only', () => {
  for (const ok of [
    '/oauth/token',
    '/oauth/token?x=1',
    '/oauth/register',
    '/oauth/revoke',
    '/mcp',
    '/.well-known/oauth-authorization-server',
    '/.well-known/oauth-protected-resource/mcp',
  ]) {
    assert.equal(isPublicCorsPath(ok), true, ok);
  }
  for (const no of ['/oauth/authorize', '/oauth/authorize/info', '/oauth/connections', '/oauth/connections/x', '/users/me', '/mcpx', '/', '/oauth/tokens']) {
    assert.equal(isPublicCorsPath(no), false, no);
  }
});
