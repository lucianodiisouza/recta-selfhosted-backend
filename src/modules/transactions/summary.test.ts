import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFinanceFixture, testPrisma } from '../../test-support/db.js';
import { monthRange, type DateFilter } from '../../shared/utils/calendar-range.js';

const { getTransactionSummary, getMonthlyRecap } = await import('./transactions.service.js');

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

/**
 * Row-by-row oracle: load the period's rows and sum in JS. Card purchases count; invoice payments
 * do not (they only move money to the card; fdbk #170).
 */
async function legacySummary(householdId: string, dateFilter?: DateFilter) {
  const prisma = await testPrisma();
  const rows = await prisma.transaction.findMany({
    where: { householdId, ...(dateFilter && { date: dateFilter }) },
  });
  let income = 0;
  let expenses = 0;
  for (const t of rows) {
    if (t.type === 'TRANSFER' || t.type === 'ALLOCATION') continue;
    if (t.attachmentUrl?.startsWith('invoice_pay:')) continue;
    if (t.type === 'INCOME') income += t.amount.toNumber();
    else if (t.type === 'EXPENSE') expenses += Math.abs(t.amount.toNumber());
  }
  return { income, expenses, balance: income - expenses, transactionCount: rows.length };
}

const close = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-6, `${what}: ${a} vs ${b}`);

test('summary and recap totals from SQL match the row-by-row sums', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFinanceFixture('summary', 5);
  // A negative expense (legacy data) must count by its absolute value, like before.
  await prisma.transaction.create({
    data: { householdId: f.householdId, accountId: f.checking.id, type: 'EXPENSE', amount: -12.34, date: new Date(Date.UTC(2026, 8, 12)) },
  });
  try {
    const all = await getTransactionSummary({ householdId: f.householdId } as never);
    const allExpected = await legacySummary(f.householdId);
    for (const k of ['income', 'expenses', 'balance'] as const) close(all[k], allExpected[k], `all ${k}`);
    assert.equal(all.transactionCount, allExpected.transactionCount);

    for (let m = 2; m <= 10; m++) {
      const month = `2026-${String(m).padStart(2, '0')}`;
      const got = await getTransactionSummary({ householdId: f.householdId, month } as never);
      const expected = await legacySummary(f.householdId, monthRange(month));
      for (const k of ['income', 'expenses', 'balance'] as const) close(got[k], expected[k], `${month} ${k}`);
      assert.equal(got.transactionCount, expected.transactionCount, `${month} count`);

      const recap = await getMonthlyRecap({ householdId: f.householdId, month });
      const prev = monthRange(`${m === 1 ? 2025 : 2026}-${String(m === 1 ? 12 : m - 1).padStart(2, '0')}`);
      const prevExpected = await legacySummary(f.householdId, prev);
      close(recap.comparison.prevIncome, prevExpected.income, `${month} prevIncome`);
      close(recap.comparison.prevExpenses, prevExpected.expenses, `${month} prevExpenses`);
      close(recap.summary.income, expected.income, `${month} recap income`);
      close(recap.summary.expenses, expected.expenses, `${month} recap expenses`);
      assert.equal(recap.summary.transactionCount, expected.transactionCount);
    }
    await assert.rejects(getTransactionSummary({} as never), { statusCode: 400 });
  } finally {
    await f.cleanup();
  }
});
