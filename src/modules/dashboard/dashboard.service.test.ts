import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFixtureHousehold, testPrisma } from '../../test-support/db.js';

const { getDashboardOverview } = await import('./dashboard.service.js');
const { getSpendingByCategory, getTransactionSummary } = await import('../transactions/transactions.service.js');

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

test('card purchases count on their own date and category; the invoice payment never counts (fdbk #170)', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('dashboard-card');
  try {
    const householdId = f.household.id;
    const checking = await prisma.account.create({
      data: { householdId, name: 'Checking', type: 'CHECKING', balance: 900, totalBalance: 900, availableBalance: 900 },
    });
    const card = await prisma.account.create({
      data: { householdId, name: 'Card', type: 'CREDIT', balance: 0, totalBalance: 0, availableBalance: 0, creditLimit: 5000, closingDay: 1, dueDay: 10 },
    });
    const day = (d: number) => new Date(Date.UTC(2026, 9, d));
    await prisma.transaction.createMany({
      data: [
        { householdId, accountId: checking.id, type: 'INCOME', categoryName: 'SALARY', amount: 1000, date: day(1) },
        { householdId, accountId: card.id, type: 'EXPENSE', categoryName: 'RESTAURANT', amount: 100, date: day(5) },
        // The invoice payment of that purchase, from checking.
        {
          householdId, accountId: checking.id, type: 'EXPENSE', categoryName: 'OTHER_EXPENSES', amount: 100, date: day(10),
          attachmentUrl: `invoice_pay:${card.id}:2026-9`,
        },
      ],
    });

    const overview = await getDashboardOverview({ householdId, month: '2026-10' } as never);
    assert.equal(overview.summary.totalIncome, 1000);
    assert.equal(overview.summary.totalExpense, 100, 'the purchase, once');
    assert.deepEqual(overview.categoryBreakdown.map((c) => [c.name, c.expense]), [['RESTAURANT', 100], ['SALARY', 0]]);
    assert.equal(overview.heatmap.data.find((d) => d.day === 5)?.amount, 100, 'spent on the purchase day');
    assert.equal(overview.heatmap.data.find((d) => d.day === 10)?.amount, 0, 'not on the payment day');
    assert.equal(overview.fixedVsVariable.variable, 100);
    assert.equal(overview.monthlyComparison.at(-1)?.expense, 100);

    const summary = await getTransactionSummary({ householdId, month: '2026-10' } as never);
    assert.equal(summary.expenses, 100);
    const byCategory = await getSpendingByCategory({ householdId, month: '2026-10' } as never);
    assert.deepEqual(byCategory.map((c) => [c.categoryName, c.total]), [['RESTAURANT', 100]]);
  } finally {
    await f.cleanup();
  }
});
