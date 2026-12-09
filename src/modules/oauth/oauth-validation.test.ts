import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatScope, isScopeSubset, isValidRedirectUri, parseScope, redirectUriMatches } from './oauth-validation.js';

test('redirect URIs: https anywhere, http only on loopback', () => {
  for (const ok of [
    'https://claude.ai/api/mcp/auth_callback',
    'https://chatgpt.com/connector_platform_oauth_redirect',
    'https://example.com:8443/cb?x=1',
    'http://localhost/callback',
    'http://localhost:6274/oauth/callback',
    'http://127.0.0.1:33418/',
    'http://[::1]:8080/cb',
  ]) {
    assert.equal(isValidRedirectUri(ok), true, ok);
  }
  for (const bad of [
    'http://example.com/cb',
    'http://localhost.evil.com/cb',
    'http://127.0.0.2/cb',
    'https://claude.ai/cb#frag',
    'https://claude.ai/cb#',
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///etc/passwd',
    'cursor://anysphere.cursor-mcp/oauth/callback',
    'https://user:pass@example.com/cb',
    '/relative/path',
    '',
    `https://example.com/${'a'.repeat(2000)}`,
    42,
    null,
  ]) {
    assert.equal(isValidRedirectUri(bad), false, String(bad));
  }
});

test('redirect matching is exact, except for the loopback port', () => {
  const registered = ['https://claude.ai/api/mcp/auth_callback', 'http://127.0.0.1:1234/callback', 'http://localhost/cb'];
  assert.equal(redirectUriMatches(registered, 'https://claude.ai/api/mcp/auth_callback'), true);
  assert.equal(redirectUriMatches(registered, 'https://claude.ai/api/mcp/auth_callback/'), false);
  assert.equal(redirectUriMatches(registered, 'https://claude.ai/api/mcp/auth_callback?x=1'), false);
  assert.equal(redirectUriMatches(registered, 'https://evil.com/api/mcp/auth_callback'), false);
  assert.equal(redirectUriMatches(registered, 'http://127.0.0.1:9999/callback'), true);
  assert.equal(redirectUriMatches(registered, 'http://127.0.0.1/callback'), true);
  assert.equal(redirectUriMatches(registered, 'http://localhost:5555/cb'), true);
  assert.equal(redirectUriMatches(registered, 'http://localhost:5555/other'), false);
  // Loopback hosts are not interchangeable
  assert.equal(redirectUriMatches(registered, 'http://localhost:1234/callback'), false);
  assert.equal(redirectUriMatches(registered, 'https://127.0.0.1:1234/callback'), false);
  assert.equal(redirectUriMatches(registered, 'http://127.0.0.1:1234/callback#x'), false);
});

test('scope parsing: default everything, write implies read, unknown rejected', () => {
  assert.deepEqual(parseScope(undefined), ['read', 'write']);
  assert.deepEqual(parseScope(''), ['read', 'write']);
  assert.deepEqual(parseScope('   '), ['read', 'write']);
  assert.deepEqual(parseScope('read'), ['read']);
  assert.deepEqual(parseScope('write'), ['read', 'write']);
  assert.deepEqual(parseScope('write read'), ['read', 'write']);
  assert.deepEqual(parseScope(' read  read '), ['read']);
  assert.equal(parseScope('read admin'), null);
  assert.equal(parseScope('READ'), null);
  assert.equal(parseScope(['read']), null);
  assert.equal(formatScope(['read']), 'read');
  assert.equal(formatScope(['read', 'write']), 'read write');
  assert.equal(isScopeSubset(['read'], ['read', 'write']), true);
  assert.equal(isScopeSubset(['read', 'write'], ['read']), false);
});
