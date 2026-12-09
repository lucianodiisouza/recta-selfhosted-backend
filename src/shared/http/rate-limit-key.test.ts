import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rateLimitKey } from './rate-limit-key.js';

function jwt(claims: Record<string, unknown>): string {
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${part({ alg: 'RS256' })}.${part(claims)}.signature`;
}

test('a Firebase token is bucketed by its uid', () => {
  assert.equal(rateLimitKey(`Bearer ${jwt({ user_id: 'fb-uid', sub: 'fb-uid' })}`, '1.1.1.1'), 'uid:fb-uid');
});

test('a local-mode token is bucketed by sub', () => {
  assert.equal(rateLimitKey(`Bearer ${jwt({ sub: 'local:abc' })}`, '1.1.1.1'), 'uid:local:abc');
});

test('no token or an unreadable one falls back to the IP', () => {
  assert.equal(rateLimitKey(undefined, '1.1.1.1'), 'ip:1.1.1.1');
  assert.equal(rateLimitKey('Bearer garbage', '1.1.1.1'), 'ip:1.1.1.1');
  assert.equal(rateLimitKey('Basic dXNlcjpwYXNz', '1.1.1.1'), 'ip:1.1.1.1');
  assert.equal(rateLimitKey(`Bearer ${jwt({ email: 'x@y.z' })}`, '1.1.1.1'), 'ip:1.1.1.1');
});

test('an MCP OAuth token gets its own mcp: bucket, never the IP or a uid', () => {
  const a = rateLimitKey('Bearer rmcp_at_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG', '1.1.1.1');
  const b = rateLimitKey('Bearer rmcp_at_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFH', '1.1.1.1');
  assert.match(a, /^mcp:[0-9a-f]{32}$/);
  assert.notEqual(a, b);
  assert.equal(rateLimitKey('Bearer rmcp_at_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG', '2.2.2.2'), a);
  // The raw token never ends up in the key
  assert.ok(!a.includes('abcdef'));
});
