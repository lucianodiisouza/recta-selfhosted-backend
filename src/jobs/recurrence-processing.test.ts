import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFinanceFixture, testPrisma } from '../test-support/db.js';
import { creditCardAvailableLimit } from '../shared/services/balance-math.js';

const { processDueRecurringTransactions, calculateNextRunDate } = await import('./recurrence-processing.js');

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

test('monthly next run keeps the calendar arithmetic', () => {
  assert.equal(calculateNextRunDate(new Date(2026, 0, 31), 'MONTHLY').getMonth(), 2); // Jan 31 + 1 month rolls over
  assert.equal(calculateNextRunDate(new Date(2026, 8, 25), 'WEEKLY').getDate(), 2);
});

test('daily job: batches, idempotency, card limit once per card, deactivation', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFinanceFixture('recurrence', 21);
  const today = new Date(2026, 8, 25); // local midnight, like the job
  const yesterday = new Date(2026, 8, 24);
  const tomorrow = new Date(2026, 8, 26);
  const base = { householdId: f.householdId, categoryName: 'FOOD', startDate: new Date(2026, 0, 1) };
  const mk = (data: Record<string, unknown>) =>
    prisma.recurringTransaction.create({ data: { ...base, amount: 10, frequency: 'MONTHLY', nextRunAt: today, accountId: f.card.id, ...data } as never });

  const cardMonthly = await mk({ amount: 49.9, description: 'card monthly' });
  const cardWeekly = await mk({ amount: 0.1, frequency: 'WEEKLY', nextRunAt: yesterday, description: 'card weekly overdue' });
  const bankDone = await mk({ accountId: f.checking.id, description: 'bank already created' });
  await prisma.transaction.create({
    data: { householdId: f.householdId, accountId: f.checking.id, type: 'EXPENSE', amount: 10, date: today, recurringTransactionId: bankDone.id, paid: false },
  });
  const bankEnding = await mk({ accountId: f.checking.id, endDate: new Date(2026, 9, 1), description: 'bank ending' });
  const notDue = await mk({ nextRunAt: tomorrow, description: 'not due' });
  const notStarted = await mk({ startDate: new Date(2026, 11, 1), description: 'not started' });

  try {
    const summary = await processDueRecurringTransactions({ today, batchSize: 2 });
    assert.equal(summary.errors.length, 0, JSON.stringify(summary.errors));
    assert.equal(summary.due, 5);
    assert.equal(summary.processed, 3);
    assert.equal(summary.skipped, 2);

    const created = await prisma.transaction.findMany({
      where: { householdId: f.householdId, recurringTransactionId: { not: null } },
      select: { recurringTransactionId: true, paid: true, amount: true },
    });
    const byRecurring = new Map(created.map((t) => [t.recurringTransactionId, t]));
    assert.equal(byRecurring.get(cardMonthly.id)?.paid, true);
    assert.equal(byRecurring.get(cardWeekly.id)?.paid, true);
    assert.equal(byRecurring.get(bankEnding.id)?.paid, false);
    assert.equal(created.filter((t) => t.recurringTransactionId === bankDone.id).length, 1, 'no duplicate');
    assert.equal(byRecurring.has(notDue.id), false);
    assert.equal(byRecurring.has(notStarted.id), false);

    const after = new Map(
      (await prisma.recurringTransaction.findMany({ where: { householdId: f.householdId } })).map((r) => [r.id, r])
    );
    // Overdue weekly: one transaction, next run computed from today (no backfill)
    assert.equal(after.get(cardWeekly.id)!.nextRunAt.toISOString().slice(0, 10), '2026-10-02');
    assert.equal(after.get(cardMonthly.id)!.nextRunAt.toISOString().slice(0, 10), '2026-10-25');
    assert.equal(after.get(bankDone.id)!.nextRunAt.toISOString().slice(0, 10), '2026-10-25');
    assert.equal(after.get(bankEnding.id)!.isActive, false);
    assert.equal(after.get(notDue.id)!.nextRunAt.toISOString().slice(0, 10), '2026-09-26');
    assert.equal(after.get(notStarted.id)!.isActive, true);

    // The card's available limit reflects both new paid purchases (recalculated once, at the end)
    const card = await prisma.account.findUniqueOrThrow({ where: { id: f.card.id } });
    const unpaid = await prisma.transaction.findMany({
      where: { accountId: f.card.id, householdId: f.householdId, paid: false, type: { in: ['INCOME', 'EXPENSE'] }, attachmentUrl: null },
      select: { type: true, amount: true },
    });
    const expected = creditCardAvailableLimit({
      balance: card.balance.toNumber(),
      totalLimit: card.totalLimit?.toNumber(),
      creditLimit: card.creditLimit?.toNumber(),
      unpaid: unpaid.map((t) => ({ type: t.type, amount: t.amount.toNumber() })),
    });
    assert.equal(card.balance.toFixed(2), (812.37 + 49.9 + 0.1).toFixed(2));
    assert.equal(card.availableLimit?.toFixed(2), expected.toFixed(2));

    // Running again the same day changes nothing
    const again = await processDueRecurringTransactions({ today, batchSize: 2 });
    assert.equal(again.processed, 0);
  } finally {
    await prisma.recurringTransaction.deleteMany({ where: { householdId: f.householdId } });
    await f.cleanup();
  }
});
