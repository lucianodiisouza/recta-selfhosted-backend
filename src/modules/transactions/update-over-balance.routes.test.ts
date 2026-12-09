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

// fdbk #211: the web refused to re-categorize an expense larger than what is left in the account.
// The expense already left the balance, so a metadata edit must not move money (nor fail), and an
// amount change only moves the difference.
test('editing an expense larger than the remaining balance only moves the amount difference', dbTest, async () => {
  const f = await createFixtureHousehold('update-over-balance');
  const app = await buildApp();
  try {
    const token = signJwt(
      { sub: f.user.firebaseUid, email: f.user.email, email_verified: true },
      process.env.AUTH_JWT_SECRET as string,
      600
    );
    const headers = { authorization: `Bearer ${token}` };
    const householdId = f.household.id;

    let res = await app.inject({
      method: 'POST',
      url: '/accounts',
      headers,
      payload: { householdId, name: 'Checking', type: 'CHECKING', balance: 1000 },
    });
    assert.equal(res.statusCode, 201, res.body);
    const accountId = res.json().data.id as string;
    const available = async () => {
      const r = await app.inject({ method: 'GET', url: `/accounts/${accountId}`, headers });
      assert.equal(r.statusCode, 200, r.body);
      return Number(r.json().data.availableBalance);
    };

    res = await app.inject({
      method: 'POST',
      url: '/transactions',
      headers,
      payload: { householdId, accountId, type: 'EXPENSE', categoryName: 'FOOD', amount: 800, date: '2026-09-12' },
    });
    assert.equal(res.statusCode, 201, res.body);
    const id = res.json().data.id as string;
    assert.equal(await available(), 200);

    res = await app.inject({ method: 'PATCH', url: `/transactions/${id}`, headers, payload: { categoryName: 'HOUSING', description: 'Aluguel' } });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(await available(), 200);

    res = await app.inject({ method: 'PATCH', url: `/transactions/${id}`, headers, payload: { amount: 900 } });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(await available(), 100);
  } finally {
    await app.close();
    await f.cleanup();
  }
});
