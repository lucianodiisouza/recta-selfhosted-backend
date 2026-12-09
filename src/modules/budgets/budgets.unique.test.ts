import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFixtureHousehold, testPrisma } from '../../test-support/db.js';
import { AppError } from '../../shared/errors/index.js';

const { createBudget } = await import('./budgets.service.js');

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

const september = new Date(2026, 8, 1);

test('a household keeps a GENERAL income and a GENERAL expense budget in the same month', dbTest, async () => {
  const f = await createFixtureHousehold('budget-types');
  try {
    const householdId = f.household.id;
    const expense = await createBudget({ householdId, categoryName: 'GENERAL', monthlyLimit: 2000, month: september, type: 'EXPENSE' } as never);
    const income = await createBudget({ householdId, categoryName: 'GENERAL', monthlyLimit: 5000, month: september, type: 'INCOME' } as never);

    assert.notEqual(expense.id, income.id);
    assert.equal(expense.type, 'EXPENSE');
    assert.equal(income.type, 'INCOME');

    // The same category, month and type is still a duplicate (400, as before).
    await assert.rejects(
      createBudget({ householdId, categoryName: 'GENERAL', monthlyLimit: 10, month: september, type: 'EXPENSE' } as never),
      (err: unknown) => err instanceof AppError && err.statusCode === 400
    );
  } finally {
    await f.cleanup();
  }
});
