import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFixtureHousehold, testPrisma } from '../../test-support/db.js';
import { AppError } from '../../shared/errors/index.js';
import { inviteMemberSchema } from './households.schema.js';

const { inviteMember, claimEmailInvites, cancelInvite, getPendingInvites } = await import('./households.service.js');

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

const input = (email: string) => inviteMemberSchema.parse({ email, role: 'EDITOR' });
const suffix = () => Math.random().toString(36).slice(2, 10);

test('the invite email is trimmed and lowercased before anything else', () => {
  assert.equal(input('  Maria.Silva@Gmail.com ').email, 'maria.silva@gmail.com');
});

test('an email with an account is found whatever its case and gets the invite at once', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('invite-case');
  const invitee = await prisma.user.create({ data: { firebaseUid: `test-${suffix()}`, email: `Mixed.${suffix()}@test.local` } });
  try {
    const invite = await inviteMember(f.household.id, f.user.id, input(`  ${invitee.email.toUpperCase()} `));
    assert.equal(invite.inviteeId, invitee.id);
    assert.equal(invite.inviteeRegistered, true);
    assert.equal((await getPendingInvites(invitee.id)).length, 1);
  } finally {
    await f.cleanup();
    await prisma.user.delete({ where: { id: invitee.id } }).catch(() => undefined);
  }
});

test('an email without an account keeps the invite until it signs in verified', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('invite-new');
  const email = `newcomer.${suffix()}@test.local`;
  let newcomerId: string | undefined;
  try {
    const invite = await inviteMember(f.household.id, f.user.id, input(email));
    assert.equal(invite.inviteeId, null);
    assert.equal(invite.inviteeRegistered, false);

    const newcomer = await prisma.user.create({ data: { firebaseUid: `test-${suffix()}`, email } });
    newcomerId = newcomer.id;

    // Unverified email: nothing is claimed
    assert.equal(await claimEmailInvites(newcomer.id, email, false), 0);
    assert.equal((await getPendingInvites(newcomer.id)).length, 0);

    // Verified: claimed once, with its notification, even when called again
    assert.equal(await claimEmailInvites(newcomer.id, email.toUpperCase(), true), 1);
    assert.equal(await claimEmailInvites(newcomer.id, email, true), 0);
    assert.equal((await getPendingInvites(newcomer.id)).length, 1);
    const notes = await prisma.notification.count({ where: { userId: newcomer.id, type: 'HOUSEHOLD_INVITE' } });
    assert.equal(notes, 1);
  } finally {
    await f.cleanup();
    if (newcomerId) await prisma.user.delete({ where: { id: newcomerId } }).catch(() => undefined);
  }
});

test('duplicates answer with specific codes and expired or cancelled invites do not block a new one', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('invite-codes');
  const email = `again.${suffix()}@test.local`;
  const code = (expected: string) => (err: unknown) => err instanceof AppError && err.code === expected;
  let otherId: string | undefined;
  try {
    await assert.rejects(inviteMember(f.household.id, f.user.id, input(f.user.email)), code('HOUSEHOLD_MEMBER_EXISTS'));

    const first = await inviteMember(f.household.id, f.user.id, input(email));
    await assert.rejects(inviteMember(f.household.id, f.user.id, input(email)), code('HOUSEHOLD_INVITE_PENDING'));

    // Expired but still PENDING in the table
    await prisma.householdInvite.update({ where: { id: first.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const second = await inviteMember(f.household.id, f.user.id, input(email));

    // Cancelled twice in a row for the same email
    await cancelInvite(second.id, f.user.id);
    const third = await inviteMember(f.household.id, f.user.id, input(email));
    await cancelInvite(third.id, f.user.id);

    // Household full
    const other = await prisma.user.create({ data: { firebaseUid: `test-${suffix()}`, email: `full.${suffix()}@test.local` } });
    otherId = other.id;
    await prisma.householdMember.create({ data: { householdId: f.household.id, userId: other.id, role: 'VIEWER' } });
    await assert.rejects(inviteMember(f.household.id, f.user.id, input(email)), code('HOUSEHOLD_FULL'));
  } finally {
    await f.cleanup();
    if (otherId) await prisma.user.delete({ where: { id: otherId } }).catch(() => undefined);
  }
});
