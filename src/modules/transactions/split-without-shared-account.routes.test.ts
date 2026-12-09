import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFixtureHousehold, testPrisma } from '../../test-support/db.js';

// Local auth mode: the test signs its own token (no Firebase involved).
process.env.AUTH_MODE = 'local';
process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-for-hs256-signing';

const { buildApp } = await import('../../app.js');
const { signJwt } = await import('../../shared/auth/local-auth.js');

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

// The mobile apps cannot share accounts with a household, so a split between members who never
// shared one used to fail with 400. The payer's own account now covers those shares.
test('a split works when no participant has shared an account, and delete restores the balance', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('split-no-shared');
  const partner = await prisma.user.create({
    data: { firebaseUid: `test-partner-${f.user.id}`, email: `partner-${f.user.id}@test.local` },
  });
  const app = await buildApp();
  try {
    await prisma.householdMember.create({
      data: { householdId: f.household.id, userId: partner.id, role: 'EDITOR' },
    });
    const token = signJwt(
      { sub: f.user.firebaseUid, email: f.user.email, email_verified: true },
      process.env.AUTH_JWT_SECRET as string,
      600
    );
    const headers = { authorization: `Bearer ${token}` };
    const householdId = f.household.id;

    const acc = await app.inject({
      method: 'POST',
      url: '/accounts',
      headers,
      payload: { householdId, name: 'Conta', type: 'CHECKING', balance: 1000 },
    });
    assert.equal(acc.statusCode, 201, acc.body);
    const accountId = acc.json().data.id as string;
    const balance = async () => {
      const res = await app.inject({ method: 'GET', url: `/accounts/${accountId}`, headers });
      assert.equal(res.statusCode, 200, res.body);
      return Number(res.json().data.balance);
    };

    const created = await app.inject({
      method: 'POST',
      url: '/transactions',
      headers,
      payload: {
        householdId,
        accountId,
        type: 'EXPENSE',
        categoryName: 'FOOD',
        amount: 100,
        date: '2026-11-06',
        isSplit: true,
        splits: [
          { userId: f.user.id, amount: 60 },
          { userId: partner.id, amount: 40 },
        ],
      },
    });
    assert.equal(created.statusCode, 201, created.body);
    const tx = created.json().data as { id: string; splits: Array<{ userId: string; amount: number }> };
    assert.equal(tx.splits.length, 2);
    // Both shares came out of the payer's account
    assert.equal(await balance(), 900);

    const del = await app.inject({ method: 'DELETE', url: `/transactions/${tx.id}`, headers });
    assert.ok(del.statusCode === 200 || del.statusCode === 204, del.body);
    assert.equal(await balance(), 1000);
    const leftovers = await prisma.transaction.count({ where: { notes: { contains: `Split da transação ${tx.id}` } } });
    assert.equal(leftovers, 0);
  } finally {
    await app.close();
    await f.cleanup();
    await prisma.user.delete({ where: { id: partner.id } }).catch(() => undefined);
  }
});
