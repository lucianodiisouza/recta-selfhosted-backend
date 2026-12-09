import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateToken,
  hashToken,
  isValidCodeVerifier,
  isValidS256Challenge,
  s256Challenge,
  safeEqual,
  verifyPkceS256,
} from './oauth-crypto.js';

// RFC 7636 Appendix B
const RFC_VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const RFC_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

test('PKCE S256 matches the RFC 7636 appendix B vector', () => {
  assert.equal(s256Challenge(RFC_VERIFIER), RFC_CHALLENGE);
  assert.equal(verifyPkceS256(RFC_VERIFIER, RFC_CHALLENGE), true);
  assert.equal(isValidS256Challenge(RFC_CHALLENGE), true);
});

test('PKCE rejects a wrong or malformed verifier', () => {
  assert.equal(verifyPkceS256(`${RFC_VERIFIER.slice(0, -1)}x`, RFC_CHALLENGE), false);
  assert.equal(verifyPkceS256('short', s256Challenge('short')), false);
  assert.equal(verifyPkceS256('a'.repeat(129), s256Challenge('a'.repeat(129))), false);
  assert.equal(verifyPkceS256(`${'a'.repeat(42)} `, s256Challenge(`${'a'.repeat(42)} `)), false);
  assert.equal(isValidCodeVerifier('a'.repeat(43)), true);
  assert.equal(isValidCodeVerifier('a'.repeat(128)), true);
  assert.equal(isValidS256Challenge('plain-challenge'), false);
});

test('generateToken: prefix + 43 base64url chars, unique', () => {
  const a = generateToken('rmcp_at_');
  const b = generateToken('rmcp_at_');
  assert.match(a, /^rmcp_at_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a, b);
  assert.match(generateToken(), /^[A-Za-z0-9_-]{43}$/);
});

test('hashToken is hex SHA-256', () => {
  assert.equal(hashToken('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('safeEqual compares content and length', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
  assert.equal(safeEqual('', ''), true);
});
