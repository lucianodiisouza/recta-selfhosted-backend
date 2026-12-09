import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFixtureHousehold, testPrisma } from '../../test-support/db.js';

// Production runs with this zone (see index.ts); month bounds must not depend on it.
process.env.TZ = 'America/Sao_Paulo';

const {
  getTransactionSummary,
  getSpendingByCategory,
  listTransactions,
  getMonthlyRecap,
  getSpendingHeatmap,
  calculateCreditCardInvoice,
  payCreditCardInvoice,
} = await import('./transactions.service.js');
const { getBudgetSummary } = await import('../budgets/budgets.service.js');
const { getDashboardOverview } = await import('../dashboard/dashboard.service.js');
const { checkBudgetThresholds } = await import('../notifications/budget-notifications.service.js');

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

/** Transaction dates are calendar dates, stored as UTC midnight. */
const day = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));
const close = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-6, `${what}: ${a} vs ${b}`);

/**
 * September 2026 expenses on its first and last day, plus the neighbours that must stay out:
 * 31 Aug and 1 Oct. Amounts are powers of two so any wrong total names the leaked row.
 */
async function monthEdgeFixture(label: string) {
  const prisma = await testPrisma();
  const base = await createFixtureHousehold(label);
  const householdId = base.household.id;
  const checking = await prisma.account.create({
    data: { householdId, name: 'Checking', type: 'CHECKING', balance: 0, totalBalance: 0, availableBalance: 0 },
  });
  const rows = [
    { description: 'aug31', amount: 1, date: day(2026, 8, 31) },
    { description: 'sep1', amount: 2, date: day(2026, 9, 1) },
    { description: 'sep30', amount: 4, date: day(2026, 9, 30) },
    { description: 'oct1', amount: 8, date: day(2026, 10, 1) },
  ];
  await prisma.transaction.createMany({
    data: rows.map((r) => ({
      householdId, accountId: checking.id, type: 'EXPENSE' as const, categoryName: 'FOOD', paid: true, ...r,
    })),
  });
  return { ...base, householdId, checking };
}

test('a month filter takes its first and last day and nothing from the neighbour months', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await monthEdgeFixture('month-edges');
  await prisma.budget.create({
    data: { householdId: f.householdId, categoryName: 'FOOD', monthlyLimit: 100, month: day(2026, 9, 1), type: 'EXPENSE' },
  });
  try {
    const month = '2026-09';
    const summary = await getTransactionSummary({ householdId: f.householdId, month } as never);
    close(summary.expenses, 6, 'summary expenses');
    assert.equal(summary.transactionCount, 2, 'summary count');

    const byCategory = await getSpendingByCategory({ householdId: f.householdId, month } as never);
    assert.deepEqual(byCategory.map((c) => [c.categoryName, c.total, c.count]), [['FOOD', 6, 2]]);

    const list = await listTransactions({ householdId: f.householdId, month, limit: 50 } as never);
    assert.deepEqual(list.data.map((t) => t.description).sort(), ['sep1', 'sep30']);

    const recap = await getMonthlyRecap({ householdId: f.householdId, month });
    close(recap.summary.expenses, 6, 'recap expenses');
    const octRecap = await getMonthlyRecap({ householdId: f.householdId, month: '2026-10' });
    close(octRecap.comparison.prevExpenses, 6, 'recap previous month expenses');

    const heatmap = await getSpendingHeatmap(f.householdId, month);
    close(heatmap.total, 6, 'heatmap total');

    const budgets = await getBudgetSummary({ householdId: f.householdId, month } as never);
    close(budgets.budgets[0].spending, 6, 'budget spending');

    const overview = await getDashboardOverview({ householdId: f.householdId, month } as never);
    close(overview.summary.totalExpense, 6, 'dashboard expenses');
    close(overview.heatmap.total, 6, 'dashboard heatmap');
    const octOverview = await getDashboardOverview({ householdId: f.householdId, month: '2026-10' } as never);
    close(octOverview.summary.totalExpense, 8, 'dashboard next month expenses');
  } finally {
    await f.cleanup();
  }
});

test('the budget alert sums only its own month', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await monthEdgeFixture('month-edges-alert');
  // Limit 8: September alone (6) is 75%; with 1 Oct leaking in (14) it would read 175%.
  await prisma.budget.create({
    data: { householdId: f.householdId, categoryName: 'FOOD', monthlyLimit: 8, month: day(2026, 9, 1), type: 'EXPENSE' },
  });
  try {
    for (const txDate of [day(2026, 9, 30), new Date(2026, 8, 30)]) {
      await prisma.notification.deleteMany({ where: { userId: f.user.id } });
      const sent = await checkBudgetThresholds(f.householdId, 'FOOD', txDate, 4, 'EXPENSE');
      assert.equal(sent?.length, 1, `alert for ${txDate.toISOString()}`);
      const meta = sent![0].metadata as { spending: number; percentage: number };
      close(meta.spending, 6, `alert spending for ${txDate.toISOString()}`);
    }
  } finally {
    await prisma.notification.deleteMany({ where: { userId: f.user.id } });
    await f.cleanup();
  }
});

/**
 * Product rule (web hint and the installment logic of every client): a card closing on the 7th
 * bills purchases from the 7th of the previous month to the 6th of the invoice month. A purchase
 * on the closing day opens the next invoice.
 */
test('a purchase on the closing day belongs to exactly one invoice, the next one', dbTest, async () => {
  const prisma = await testPrisma();
  const base = await createFixtureHousehold('closing-day');
  const householdId = base.household.id;
  const checking = await prisma.account.create({
    data: { householdId, name: 'Checking', type: 'CHECKING', balance: 1000, totalBalance: 1000, availableBalance: 1000 },
  });
  const card = await prisma.account.create({
    data: {
      householdId, name: 'Card', type: 'CREDIT', balance: 7, totalBalance: 7, availableBalance: 7,
      creditLimit: 1000, closingDay: 7, dueDay: 15,
    },
  });
  const purchases = [
    { description: 'aug7', amount: 16, date: day(2026, 8, 7) }, // first day of the September invoice
    { description: 'sep6', amount: 1, date: day(2026, 9, 6) }, // last day of the September invoice
    { description: 'sep7', amount: 2, date: day(2026, 9, 7) }, // closing day: October invoice
    { description: 'oct6', amount: 4, date: day(2026, 10, 6) }, // last day of the October invoice
  ];
  await prisma.transaction.createMany({
    data: purchases.map((p) => ({
      householdId, accountId: card.id, type: 'EXPENSE' as const, categoryName: 'FOOD', paid: false, ...p,
    })),
  });
  try {
    const invoiceRows = async (month: string) =>
      (await calculateCreditCardInvoice(card.id, month, householdId)).data.invoiceTransactions.map((t) => t.description).sort();
    assert.deepEqual(await invoiceRows('2026-08'), []);
    assert.deepEqual(await invoiceRows('2026-09'), ['aug7', 'sep6']);
    assert.deepEqual(await invoiceRows('2026-10'), ['oct6', 'sep7']);

    const sep = await calculateCreditCardInvoice(card.id, '2026-09', householdId);
    close(sep.data.currentExpenses, 17, 'September invoice spending');
    const oct = await calculateCreditCardInvoice(card.id, '2026-10', householdId);
    close(oct.data.previousBalance, 17, 'October previous balance');
    close(oct.data.currentExpenses, 6, 'October invoice spending');

    // Paying September settles only September's purchases.
    await payCreditCardInvoice({ householdId, accountId: card.id, sourceAccountId: checking.id, month: '2026-09' } as never);
    const paid = await prisma.transaction.findMany({
      where: { accountId: card.id, paid: true, attachmentUrl: null },
      select: { description: true },
    });
    assert.deepEqual(paid.map((t) => t.description).sort(), ['aug7', 'sep6']);
  } finally {
    await base.cleanup();
  }
});
