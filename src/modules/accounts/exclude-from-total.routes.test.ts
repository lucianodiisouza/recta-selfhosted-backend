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

// fdbk #207: an account can stay active but out of the total balance (an emergency reserve).
test('an account left out of the total keeps its balance but leaves the totals', dbTest, async () => {
  const f = await createFixtureHousehold('exclude-from-total');
  const app = await buildApp();
  try {
    const token = signJwt(
      { sub: f.user.firebaseUid, email: f.user.email, email_verified: true },
      process.env.AUTH_JWT_SECRET as string,
      600
    );
    const headers = { authorization: `Bearer ${token}` };
    const householdId = f.household.id;
    const create = async (payload: Record<string, unknown>) => {
      const res = await app.inject({ method: 'POST', url: '/accounts', headers, payload: { householdId, ...payload } });
      assert.equal(res.statusCode, 201, res.body);
      return res.json().data as { id: string; excludeFromTotal: boolean };
    };
    const totals = async () => {
      const list = await app.inject({ method: 'GET', url: `/accounts?householdId=${householdId}`, headers });
      assert.equal(list.statusCode, 200, list.body);
      const summary = await app.inject({ method: 'GET', url: `/accounts/summary?householdId=${householdId}`, headers });
      assert.equal(summary.statusCode, 200, summary.body);
      const data = list.json().data as { totals: Array<{ currency: string; amount: number }> };
      return {
        list: data.totals.find(t => t.currency === 'BRL')?.amount ?? 0,
        summary: (summary.json().data as { byCurrency: Record<string, number> }).byCurrency.BRL ?? 0,
      };
    };

    const checking = await create({ name: 'Corrente', type: 'CHECKING', balance: 1000 });
    assert.equal(checking.excludeFromTotal, false);
    const reserve = await create({ name: 'Reserva', type: 'INVESTMENT', balance: 5000, excludeFromTotal: true });
    assert.equal(reserve.excludeFromTotal, true);
    assert.deepEqual(await totals(), { list: 1000, summary: 1000 });

    // Turning it back on puts the balance in the total again
    const patch = await app.inject({
      method: 'PATCH',
      url: `/accounts/${reserve.id}`,
      headers,
      payload: { excludeFromTotal: false },
    });
    assert.equal(patch.statusCode, 200, patch.body);
    assert.equal(patch.json().data.excludeFromTotal, false);
    assert.deepEqual(await totals(), { list: 6000, summary: 6000 });
  } finally {
    await app.close();
    await f.cleanup();
  }
});
