import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFixtureHousehold, testPrisma } from '../../test-support/db.js';
import { AppError } from '../../shared/errors/index.js';

const { createJoinCode, getActiveJoinCode, revokeJoinCode, previewJoinCode, redeemJoinCode, normalizeCode, generateCode } =
  await import('./join-codes.service.js');

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

const code = (expected: string) => (err: unknown) => err instanceof AppError && err.code === expected;
const suffix = () => Math.random().toString(36).slice(2, 10);

test('codes avoid look-alike characters and read back from any typed or pasted form', () => {
  for (let i = 0; i < 200; i += 1) assert.match(generateCode(), /^[A-HJKMNP-Z2-9]{8}$/);
  assert.equal(normalizeCode(' abcd-2345 '), 'ABCD2345');
  assert.equal(normalizeCode('https://www.recta.app/join/ABCD-2345'), 'ABCD2345');
});

test('a code joins the household at once, only once, with its role', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('join-code');
  const guest = await prisma.user.create({ data: { firebaseUid: `test-${suffix()}`, email: `guest.${suffix()}@test.local` } });
  const late = await prisma.user.create({ data: { firebaseUid: `test-${suffix()}`, email: `late.${suffix()}@test.local` } });
  try {
    const created = await createJoinCode(f.household.id, f.user.id, 'EDITOR');
    assert.equal((await getActiveJoinCode(f.household.id))?.id, created.id);

    const typed = `${created.code.slice(0, 4).toLowerCase()}-${created.code.slice(4)}`;
    const preview = await previewJoinCode(typed, guest.id);
    assert.equal(preview.householdName, f.household.name);
    assert.equal(preview.role, 'EDITOR');
    assert.equal(preview.alreadyMember, false);

    const joined = await redeemJoinCode(typed, guest.id);
    assert.equal(joined.householdId, f.household.id);
    const member = await prisma.householdMember.findUnique({
      where: { householdId_userId: { householdId: f.household.id, userId: guest.id } },
    });
    assert.equal(member?.role, 'EDITOR');

    // Used: nobody else gets in with it, and it is no longer the active one
    await assert.rejects(redeemJoinCode(created.code, late.id), code('JOIN_CODE_INVALID'));
    assert.equal(await getActiveJoinCode(f.household.id), null);
  } finally {
    await f.cleanup();
    await prisma.user.deleteMany({ where: { id: { in: [guest.id, late.id] } } });
  }
});

test('a new code revokes the previous one; revoked, expired and unknown codes look the same', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('join-revoke');
  const guest = await prisma.user.create({ data: { firebaseUid: `test-${suffix()}`, email: `g.${suffix()}@test.local` } });
  try {
    const first = await createJoinCode(f.household.id, f.user.id, 'VIEWER');
    const second = await createJoinCode(f.household.id, f.user.id, 'VIEWER');
    await assert.rejects(previewJoinCode(first.code, guest.id), code('JOIN_CODE_INVALID'));

    await revokeJoinCode(f.household.id, second.id);
    await assert.rejects(redeemJoinCode(second.code, guest.id), code('JOIN_CODE_INVALID'));

    const third = await createJoinCode(f.household.id, f.user.id, 'VIEWER');
    await prisma.householdJoinCode.update({ where: { id: third.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await assert.rejects(redeemJoinCode(third.code, guest.id), code('JOIN_CODE_INVALID'));

    await assert.rejects(redeemJoinCode('ZZZZZZZZ', guest.id), code('JOIN_CODE_INVALID'));
    await assert.rejects(redeemJoinCode('short', guest.id), code('JOIN_CODE_INVALID'));
  } finally {
    await f.cleanup();
    await prisma.user.delete({ where: { id: guest.id } }).catch(() => undefined);
  }
});

test('members and full households are refused with their own codes', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('join-full');
  const guest = await prisma.user.create({ data: { firebaseUid: `test-${suffix()}`, email: `g.${suffix()}@test.local` } });
  const extra = await prisma.user.create({ data: { firebaseUid: `test-${suffix()}`, email: `x.${suffix()}@test.local` } });
  try {
    const created = await createJoinCode(f.household.id, f.user.id, 'VIEWER');
    await assert.rejects(redeemJoinCode(created.code, f.user.id), code('HOUSEHOLD_MEMBER_EXISTS'));
    assert.equal((await previewJoinCode(created.code, f.user.id)).alreadyMember, true);

    await prisma.householdMember.create({ data: { householdId: f.household.id, userId: extra.id, role: 'VIEWER' } });
    await assert.rejects(redeemJoinCode(created.code, guest.id), code('HOUSEHOLD_FULL'));
    await assert.rejects(createJoinCode(f.household.id, f.user.id, 'VIEWER'), code('HOUSEHOLD_FULL'));
  } finally {
    await f.cleanup();
    await prisma.user.deleteMany({ where: { id: { in: [guest.id, extra.id] } } });
  }
});
