import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transactionsForAccount } from './account-filter.js';

type Row = { accountId: string | null; fromAccountId: string | null; toAccountId: string | null };

// Mirrors how Prisma evaluates the OR clause, so the rule is checked without a database.
function matches(row: Row, accountId: string): boolean {
  const where = transactionsForAccount(accountId) as { OR: Partial<Row>[] };
  return where.OR.some(cond =>
    (Object.keys(cond) as (keyof Row)[]).every(key => row[key] === cond[key]),
  );
}

test('single-row transfer shows up on both the source and the destination account', () => {
  const row = { accountId: null, fromAccountId: 'checking', toAccountId: 'invest' };
  assert.equal(matches(row, 'checking'), true);
  assert.equal(matches(row, 'invest'), true);
  assert.equal(matches(row, 'other'), false);
});

test('legacy two-row transfer lists each side only on its own account', () => {
  const out = { accountId: 'checking', fromAccountId: 'checking', toAccountId: 'invest' };
  const inn = { accountId: 'invest', fromAccountId: 'checking', toAccountId: 'invest' };
  assert.deepEqual([matches(out, 'checking'), matches(inn, 'checking')], [true, false]);
  assert.deepEqual([matches(out, 'invest'), matches(inn, 'invest')], [false, true]);
});

test('regular income/expense still matches by accountId', () => {
  const row = { accountId: 'invest', fromAccountId: null, toAccountId: null };
  assert.equal(matches(row, 'invest'), true);
  assert.equal(matches(row, 'checking'), false);
});
