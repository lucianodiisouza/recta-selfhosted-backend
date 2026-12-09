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

test('budget routes: GENERAL income and expense coexist; a unique-key clash is a 409, not a 500', dbTest, async () => {
  const f = await createFixtureHousehold('budget-routes');
  const app = await buildApp();
  try {
    const token = signJwt(
      { sub: f.user.firebaseUid, email: f.user.email, email_verified: true },
      process.env.AUTH_JWT_SECRET as string,
      600
    );
    const headers = { authorization: `Bearer ${token}` };
    const create = (type: string, monthlyLimit: number) =>
      app.inject({
        method: 'POST',
        url: '/budgets',
        headers,
        payload: { householdId: f.household.id, categoryName: 'GENERAL', monthlyLimit, month: '2026-09-01', type },
      });

    const expense = await create('EXPENSE', 2000);
    assert.equal(expense.statusCode, 201, expense.body);
    const income = await create('INCOME', 5000);
    assert.equal(income.statusCode, 201, income.body);

    // Same category, month and type: still rejected by the pre-check (400, unchanged contract).
    const duplicate = await create('EXPENSE', 10);
    assert.equal(duplicate.statusCode, 400, duplicate.body);

    // Moving the expense budget onto the existing income one hits the unique key: 409 with a clear message.
    const clash = await app.inject({
      method: 'PATCH',
      url: `/budgets/${expense.json().data.id}`,
      headers,
      payload: { type: 'INCOME' },
    });
    assert.equal(clash.statusCode, 409, clash.body);
    const error = clash.json().error;
    assert.equal(error.code, 'CONFLICT');
    assert.match(error.message, /already exists/i);
  } finally {
    await app.close();
    await f.cleanup();
  }
});

test('a budget on a custom expense category is accepted and counts its transactions (fdbk #226)', dbTest, async () => {
  const f = await createFixtureHousehold('budget-custom-category');
  const app = await buildApp();
  try {
    const token = signJwt(
      { sub: f.user.firebaseUid, email: f.user.email, email_verified: true },
      process.env.AUTH_JWT_SECRET as string,
      600
    );
    const headers = { authorization: `Bearer ${token}` };
    const householdId = f.household.id;

    let res = await app.inject({ method: 'POST', url: '/categories', headers, payload: { householdId, name: 'Pet', type: 'EXPENSE' } });
    assert.ok(res.statusCode === 200 || res.statusCode === 201, res.body);
    const petCategory = `CUSTOM:${res.json().data.id}`;
    res = await app.inject({ method: 'POST', url: '/categories', headers, payload: { householdId, name: 'Bonus', type: 'INCOME' } });
    assert.ok(res.statusCode === 200 || res.statusCode === 201, res.body);
    const bonusCategory = `CUSTOM:${res.json().data.id}`;

    res = await app.inject({
      method: 'POST',
      url: '/budgets',
      headers,
      payload: { householdId, categoryName: petCategory, monthlyLimit: 300, month: '2026-09-01', type: 'EXPENSE' },
    });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(res.json().data.categoryName, petCategory);

    // An income custom category does not fit an expense budget
    res = await app.inject({
      method: 'POST',
      url: '/budgets',
      headers,
      payload: { householdId, categoryName: bonusCategory, monthlyLimit: 300, month: '2026-09-01', type: 'EXPENSE' },
    });
    assert.equal(res.statusCode, 400, res.body);

    res = await app.inject({
      method: 'POST',
      url: '/accounts',
      headers,
      payload: { householdId, name: 'Checking', type: 'CHECKING', balance: 1000 },
    });
    assert.equal(res.statusCode, 201, res.body);
    const accountId = res.json().data.id as string;
    for (const [amount, categoryName] of [[120, petCategory], [30.5, petCategory], [99, 'FOOD']] as const) {
      res = await app.inject({
        method: 'POST',
        url: '/transactions',
        headers,
        payload: { householdId, accountId, type: 'EXPENSE', categoryName, amount, date: '2026-09-12' },
      });
      assert.equal(res.statusCode, 201, res.body);
    }

    res = await app.inject({ method: 'GET', url: `/budgets/summary?householdId=${householdId}&month=2026-09`, headers });
    assert.equal(res.statusCode, 200, res.body);
    const pet = res.json().data.budgets.find((b: { categoryName: string }) => b.categoryName === petCategory);
    assert.ok(pet, res.body);
    assert.equal(pet.spending, 150.5);
    assert.equal(pet.remaining, 149.5);
  } finally {
    await app.close();
    await f.cleanup();
  }
});
