import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isUniqueViolation, withClientId } from './idempotency.js';

const uniqueViolation = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });

test('creates without lookup when no clientId is given', async () => {
  let lookups = 0;
  const out = await withClientId({
    find: async () => { lookups++; return 'existing'; },
    create: async () => 'created',
  });
  assert.deepEqual(out, { result: 'created', replayed: false });
  assert.equal(lookups, 0);
});

test('returns the existing row without creating when the clientId was seen', async () => {
  let creates = 0;
  const out = await withClientId({
    clientId: 'k',
    find: async () => 'existing',
    create: async () => { creates++; return 'created'; },
  });
  assert.deepEqual(out, { result: 'existing', replayed: true });
  assert.equal(creates, 0);
});

test('creates when the clientId is new', async () => {
  const out = await withClientId({ clientId: 'k', find: async () => null, create: async () => 'created' });
  assert.deepEqual(out, { result: 'created', replayed: false });
});

test('returns the winner when a concurrent request hits the unique constraint', async () => {
  let lookups = 0;
  const out = await withClientId({
    clientId: 'k',
    find: async () => (lookups++ === 0 ? null : 'winner'),
    create: async () => { throw uniqueViolation; },
  });
  assert.deepEqual(out, { result: 'winner', replayed: true });
});

test('rethrows a unique violation that is not about the clientId', async () => {
  await assert.rejects(
    withClientId({ clientId: 'k', find: async () => null, create: async () => { throw uniqueViolation; } }),
    uniqueViolation,
  );
});

test('rethrows other errors', async () => {
  const boom = new Error('boom');
  await assert.rejects(withClientId({ clientId: 'k', find: async () => null, create: async () => { throw boom; } }), boom);
});

test('isUniqueViolation only matches P2002', () => {
  assert.equal(isUniqueViolation(uniqueViolation), true);
  assert.equal(isUniqueViolation({ code: 'P2025' }), false);
  assert.equal(isUniqueViolation(null), false);
});
