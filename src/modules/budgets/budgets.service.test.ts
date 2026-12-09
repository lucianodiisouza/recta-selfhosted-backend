import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFinanceFixture, testPrisma } from '../../test-support/db.js';
import { calendarDay, monthRange, type DateFilter } from '../../shared/utils/calendar-range.js';

const { getBudgetSummary } = await import('./budgets.service.js');

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

/**
 * Per-budget math row by row: sum |amount| of the budget's rows in JS. Invoice payments never
 * count (card purchases already do; fdbk #170).
 */
async function legacySpending(
  householdId: string,
  budget: { categoryName: string; type: string },
  dateFilter?: DateFilter
) {
  const prisma = await testPrisma();
  const where =
    budget.categoryName === 'GENERAL'
      ? { householdId, type: budget.type as never, ...(dateFilter && { date: dateFilter }) }
      : { householdId, categoryName: budget.categoryName, ...(dateFilter && { date: dateFilter }) };
  const rows = await prisma.transaction.findMany({ where, select: { amount: true, attachmentUrl: true } });
  return rows
    .filter((t) => !t.attachmentUrl?.startsWith('invoice_pay:'))
    .reduce((sum, t) => sum + Math.abs(t.amount.toNumber()), 0);
}

test('budget spending from one grouped query matches the per-budget sums', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFinanceFixture('budgets', 3);
  const sep = new Date(2026, 8, 1);
  const aug = new Date(2026, 7, 1);
  await prisma.budget.createMany({
    data: [
      { householdId: f.householdId, categoryName: 'FOOD', monthlyLimit: 300, month: sep, type: 'EXPENSE' },
      { householdId: f.householdId, categoryName: 'GENERAL', monthlyLimit: 2000, month: sep, type: 'EXPENSE' },
      { householdId: f.householdId, categoryName: 'SALARY', monthlyLimit: 5000, month: sep, type: 'INCOME' },
      // GENERAL of the other type lives in another month (one row per category and month).
      { householdId: f.householdId, categoryName: 'GENERAL', monthlyLimit: 1500, month: aug, type: 'INCOME' },
      { householdId: f.householdId, categoryName: 'HOUSING', monthlyLimit: 10, month: aug, type: 'EXPENSE' },
    ],
  });
  try {
    const month = '2026-09';
    // A custom range is inclusive of its end day.
    const [start, end] = [calendarDay(2026, 9, 1), calendarDay(2026, 9, 30)];
    const summary = await getBudgetSummary({ householdId: f.householdId, month } as never);
    // Only September's budgets are summarized for a month query.
    assert.deepEqual(summary.budgets.map((b) => b.categoryName).sort(), ['FOOD', 'GENERAL', 'SALARY']);

    const budgets = await prisma.budget.findMany({ where: { householdId: f.householdId, month: sep } });
    let total = 0;
    for (const b of summary.budgets) {
      const row = budgets.find((x) => x.id === b.budgetId)!;
      const expected = await legacySpending(f.householdId, row, monthRange(month));
      assert.ok(Math.abs(b.spending - expected) < 1e-6, `${b.categoryName}/${row.type}: ${b.spending} vs ${expected}`);
      assert.ok(Math.abs(b.remaining - (row.monthlyLimit.toNumber() - expected)) < 1e-6);
      assert.equal(b.isOverBudget, expected > row.monthlyLimit.toNumber());
      total += expected;
    }
    assert.ok(Math.abs(summary.totalSpending - total) < 1e-6);
    assert.equal(summary.totalLimit, 300 + 2000 + 5000);

    // A date range (no month) keeps summarizing every budget, all against the same range.
    const ranged = await getBudgetSummary({ householdId: f.householdId, startDate: start, endDate: end } as never);
    assert.equal(ranged.budgets.length, 5);
    const generalIncome = ranged.budgets.find((b) => b.categoryName === 'GENERAL' && b.monthlyLimit === 1500)!;
    const generalIncomeExpected = await legacySpending(f.householdId, { categoryName: 'GENERAL', type: 'INCOME' }, { gte: start, lte: end });
    assert.ok(Math.abs(generalIncome.spending - generalIncomeExpected) < 1e-6);
    const housing = ranged.budgets.find((b) => b.categoryName === 'HOUSING')!;
    const housingExpected = await legacySpending(f.householdId, { categoryName: 'HOUSING', type: 'EXPENSE' }, { gte: start, lte: end });
    assert.ok(Math.abs(housing.spending - housingExpected) < 1e-6);
  } finally {
    await f.cleanup();
  }
});
