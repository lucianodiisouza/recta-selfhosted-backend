import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFixtureHousehold, testPrisma } from '../../test-support/db.js';

const { checkBudgetThresholds } = await import('./budget-notifications.service.js');

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

test('budget alert uses the month spending summed in SQL and fires once per threshold', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('budget-alert');
  const householdId = f.household.id;
  // Dedupe looks at notifications created during the budget's month: use the current month.
  const now = new Date();
  const [y, m0] = [now.getFullYear(), now.getMonth()];
  const sep = new Date(y, m0, 1);
  await prisma.budget.create({ data: { householdId, categoryName: 'FOOD', monthlyLimit: 100, month: sep, type: 'EXPENSE' } });
  const day = (d: number, monthOffset = 0) => new Date(Date.UTC(y, m0 + monthOffset, d));
  await prisma.transaction.createMany({
    data: [
      { householdId, type: 'EXPENSE', categoryName: 'FOOD', amount: 40.1, date: day(2) },
      { householdId, type: 'EXPENSE', categoryName: 'FOOD', amount: 0.2, date: day(3) },
      { householdId, type: 'EXPENSE', categoryName: 'FOOD', amount: -39.9, date: day(15) }, // |amount| counts
      { householdId, type: 'INCOME', categoryName: 'FOOD', amount: 500, date: day(15) }, // not an expense
      { householdId, type: 'EXPENSE', categoryName: 'HOUSING', amount: 500, date: day(15) }, // other category
      { householdId, type: 'EXPENSE', categoryName: 'FOOD', amount: 500, date: day(20, -1) }, // other month
    ],
  });
  try {
    const sent = await checkBudgetThresholds(householdId, 'FOOD', new Date(y, m0, 20), 1, 'EXPENSE');
    assert.equal(sent?.length, 1);
    const meta = sent![0].metadata as { percentage: number; spending: number };
    assert.ok(Math.abs(meta.spending - 80.2) < 1e-9, `spending ${meta.spending}`);
    assert.equal(meta.percentage, 80.2);

    // Same threshold again: no duplicate
    const again = await checkBudgetThresholds(householdId, 'FOOD', new Date(y, m0, 21), 1, 'EXPENSE');
    assert.equal(again?.length, 0);
  } finally {
    await prisma.notification.deleteMany({ where: { userId: f.user.id } });
    await f.cleanup();
  }
});
