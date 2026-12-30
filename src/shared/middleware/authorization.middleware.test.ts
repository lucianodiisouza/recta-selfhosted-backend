import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFixtureHousehold, testPrisma } from '../../test-support/db.js';

const { requireHouseholdMember, requireEditor, getUserByFirebaseUid, safeUserSelect } =
  await import('./authorization.middleware.js');
const { clearUserRefCache } = await import('../services/user-ref-cache.js');

function requestFor(user: { firebaseUid: string; email: string }) {
  return { authUser: { uid: user.firebaseUid, email: user.email, emailVerified: true } } as never;
}

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

test('member gets the membership, stranger gets 403, unknown household 404', dbTest, async () => {
  const a = await createFixtureHousehold('authz-a');
  const b = await createFixtureHousehold('authz-b');
  try {
    clearUserRefCache();
    const m = await requireHouseholdMember(requestFor(a.user), a.household.id);
    assert.equal(m.userId, a.user.id);
    assert.equal(m.role, 'OWNER');
    await assert.rejects(requireHouseholdMember(requestFor(a.user), b.household.id), { statusCode: 403 });
    await assert.rejects(
      requireHouseholdMember(requestFor(a.user), '00000000-0000-4000-8000-000000000000'),
      { statusCode: 404 }
    );
  } finally {
    await a.cleanup();
    await b.cleanup();
  }
});

test('role changes and removals apply on the very next request (membership is never cached)', dbTest, async () => {
  const prisma = await testPrisma();
  const owner = await createFixtureHousehold('authz-owner');
  const guest = await createFixtureHousehold('authz-guest');
  try {
    clearUserRefCache();
    const member = await prisma.householdMember.create({
      data: { householdId: owner.household.id, userId: guest.user.id, role: 'EDITOR' },
    });
    await requireEditor(requestFor(guest.user), owner.household.id);

    await prisma.householdMember.update({ where: { id: member.id }, data: { role: 'VIEWER' } });
    await assert.rejects(requireEditor(requestFor(guest.user), owner.household.id), { statusCode: 403 });

    await prisma.householdMember.delete({ where: { id: member.id } });
    await assert.rejects(requireHouseholdMember(requestFor(guest.user), owner.household.id), { statusCode: 403 });
  } finally {
    await owner.cleanup();
    await guest.cleanup();
  }
});

test('the personal household is the oldest one the user belongs to', dbTest, async () => {
  const prisma = await testPrisma();
  const { getOrCreatePersonalHousehold } = await import('../../modules/households/households.service.js');
  const personal = await createFixtureHousehold('personal');
  const shared = await prisma.household.create({
    data: { name: 'shared later', members: { create: { userId: personal.user.id, role: 'EDITOR' } } },
  });
  try {
    const found = await getOrCreatePersonalHousehold(personal.user.id, personal.user.email);
    assert.equal(found.id, personal.household.id);
    assert.equal(found.name, personal.household.name);
  } finally {
    await prisma.household.delete({ where: { id: shared.id } });
    await personal.cleanup();
  }
});

test('safeUserSelect never includes the password hash', () => {
  assert.equal('passwordHash' in safeUserSelect, false);
});

test('getUserByFirebaseUid does not return the password hash', dbTest, async () => {
  const prisma = await testPrisma();
  const fixture = await createFixtureHousehold('authz-hash');
  try {
    await prisma.user.update({
      where: { id: fixture.user.id },
      data: { passwordHash: 'scrypt$test-only-dummy-hash' },
    });
    const user = await getUserByFirebaseUid(fixture.user.firebaseUid, fixture.user.email, true);
    assert.equal(user.id, fixture.user.id);
    assert.equal('passwordHash' in user, false);
  } finally {
    await fixture.cleanup();
  }
});
