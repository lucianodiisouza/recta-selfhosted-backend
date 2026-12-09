import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ownerSuccessor } from './household-succession.js';

const m = (id: string, role: string, day: number) => ({ id, role, createdAt: new Date(2026, 0, day) });

test('the oldest remaining member inherits a household its owner leaves', () => {
  const owner = m('owner', 'OWNER', 1);
  const members = [owner, m('late', 'EDITOR', 9), m('early', 'VIEWER', 3)];
  assert.equal(ownerSuccessor(owner, members)?.id, 'early');
});

test('nobody is promoted when the leaver is not the owner', () => {
  const editor = m('editor', 'EDITOR', 2);
  assert.equal(ownerSuccessor(editor, [m('owner', 'OWNER', 1), editor]), null);
});

test('nobody is promoted when another owner remains or no one is left', () => {
  const owner = m('owner', 'OWNER', 1);
  assert.equal(ownerSuccessor(owner, [owner, m('co', 'OWNER', 2)]), null);
  assert.equal(ownerSuccessor(owner, [owner]), null);
});
