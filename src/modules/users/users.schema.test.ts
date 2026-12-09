import { test } from 'node:test';
import assert from 'node:assert/strict';
import { updateUserPreferencesSchema } from './users.schema.js';

test('isPremium sent by a client is silently dropped, not applied', () => {
  const parsed = updateUserPreferencesSchema.parse({ displayName: 'Ana', isPremium: true });
  assert.deepEqual(parsed, { displayName: 'Ana' });
});

test('referralCode sent by a client is silently dropped: the own code is server-generated', () => {
  const parsed = updateUserPreferencesSchema.parse({ theme: 'dark', referralCode: 'SOMEONES' });
  assert.deepEqual(parsed, { theme: 'dark' });
});
