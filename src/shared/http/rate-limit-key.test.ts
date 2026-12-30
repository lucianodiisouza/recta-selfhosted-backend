import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rateLimitKey } from './rate-limit-key.js';

test('bucket is the client IP', () => {
  assert.equal(rateLimitKey('1.1.1.1'), 'ip:1.1.1.1');
  assert.equal(rateLimitKey('2001:db8::1'), 'ip:2001:db8::1');
});

test('same IP always lands in the same bucket (no token-derived buckets)', () => {
  // A forged token cannot mint a fresh bucket: the key takes no token input.
  assert.equal(rateLimitKey('1.1.1.1'), rateLimitKey('1.1.1.1'));
  assert.notEqual(rateLimitKey('1.1.1.1'), rateLimitKey('2.2.2.2'));
});
