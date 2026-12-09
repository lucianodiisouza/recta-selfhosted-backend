import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickReferrer, referralCodeFor } from './referral-code.js';

test('the code is the first 8 uid characters, uppercased', () => {
  assert.equal(referralCodeFor('abC12-3de45fgh'), 'ABC123DE');
});

test('a unique code resolves to its user', () => {
  const alice = { id: 'alice', firebaseUid: 'zzzzzzzzzz' };
  assert.equal(pickReferrer([alice], 'ALICECODE'), alice);
});

test('a copied code resolves to the user whose uid derives it', () => {
  const owner = { id: 'owner', firebaseUid: 'abcd1234xyz' };
  const copycat = { id: 'copycat', firebaseUid: 'qwerty99' };
  assert.equal(pickReferrer([copycat, owner], 'ABCD1234'), owner);
});

test('an ambiguous code with no rightful owner resolves to nobody', () => {
  const a = { id: 'a', firebaseUid: 'aaaaaaaaaa' };
  const b = { id: 'b', firebaseUid: 'bbbbbbbbbb' };
  assert.equal(pickReferrer([a, b], 'CUSTOM'), null);
  assert.equal(pickReferrer([], 'CUSTOM'), null);
});
