import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAccountInScope, type ScopeMember } from './account-scope.js';

const SHARED = 'shared-household';

function member(overrides: Partial<ScopeMember> = {}): ScopeMember {
  return {
    userId: 'bob',
    personalHouseholdId: 'bob-personal',
    sharedAccountIds: [],
    allowPersonalAccountAccess: false,
    ...overrides,
  };
}

const bobAccount = { id: 'bob-checking', householdId: 'bob-personal' };

test('an account of the household itself is always in scope', () => {
  assert.equal(isAccountInScope({ id: 'a', householdId: SHARED }, SHARED, [], 'alice'), true);
});

test('a personal account the owner still shares is in scope', () => {
  const members = [member({ sharedAccountIds: ['bob-checking'] })];
  assert.equal(isAccountInScope(bobAccount, SHARED, members, 'alice'), true);
});

test('a personal account shared through the legacy allow-all flag is in scope', () => {
  const members = [member({ allowPersonalAccountAccess: true })];
  assert.equal(isAccountInScope(bobAccount, SHARED, members, 'alice'), true);
});

test('the owner may always touch their own personal account', () => {
  assert.equal(isAccountInScope(bobAccount, SHARED, [member()], 'bob'), true);
});

test('another member cannot touch a personal account that is no longer shared', () => {
  assert.equal(isAccountInScope(bobAccount, SHARED, [member()], 'alice'), false);
});

test('nobody can touch the personal account of someone who left the household', () => {
  assert.equal(isAccountInScope(bobAccount, SHARED, [], 'alice'), false);
  assert.equal(isAccountInScope(bobAccount, SHARED, [], undefined), false);
});

test('an account from an unrelated household is out of scope', () => {
  const stranger = { id: 'x', householdId: 'someone-else' };
  assert.equal(isAccountInScope(stranger, SHARED, [member({ allowPersonalAccountAccess: true })], 'alice'), false);
});
