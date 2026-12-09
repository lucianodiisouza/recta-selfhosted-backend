import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  USER_REF_CACHE_LIMITS,
  clearUserRefCache,
  forgetUserRef,
  getCachedUserRef,
  rememberUserRef,
} from './user-ref-cache.js';

beforeEach(() => clearUserRefCache());

test('returns a remembered user until the TTL runs out', () => {
  rememberUserRef('uid-a', { id: 'u1', email: 'a@x.com' }, 1_000);
  assert.deepEqual(getCachedUserRef('uid-a', 1_000 + USER_REF_CACHE_LIMITS.TTL_MS - 1), { id: 'u1', email: 'a@x.com' });
  assert.equal(getCachedUserRef('uid-a', 1_000 + USER_REF_CACHE_LIMITS.TTL_MS), undefined);
});

test('forgetting a user drops every subject that points at it', () => {
  rememberUserRef('old-uid', { id: 'u1', email: 'a@x.com' });
  rememberUserRef('new-uid', { id: 'u1', email: 'a@x.com' });
  rememberUserRef('other', { id: 'u2', email: 'b@x.com' });
  forgetUserRef('u1');
  assert.equal(getCachedUserRef('old-uid'), undefined);
  assert.equal(getCachedUserRef('new-uid'), undefined);
  assert.deepEqual(getCachedUserRef('other'), { id: 'u2', email: 'b@x.com' });
});

test('stays bounded, evicting the oldest entry', () => {
  for (let i = 0; i <= USER_REF_CACHE_LIMITS.MAX_ENTRIES; i++) {
    rememberUserRef(`uid-${i}`, { id: `u${i}`, email: `${i}@x.com` });
  }
  assert.equal(getCachedUserRef('uid-0'), undefined);
  assert.ok(getCachedUserRef(`uid-${USER_REF_CACHE_LIMITS.MAX_ENTRIES}`));
});
