import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFinanceFixture, testPrisma } from '../../test-support/db.js';

const { projectOccurrenceDates, firstOccurrence, getRecurringProjections } = await import('./recurring-projections.js');
const { executeRecurringTransaction } = await import('./recurring-transactions.service.js');

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

const d = (y: number, m: number, day: number) => new Date(y, m - 1, day);
const u = (y: number, m: number, day: number) => new Date(Date.UTC(y, m - 1, day));
const iso = (dates: Date[]) => dates.map((x) => `${x.getUTCMonth() + 1}/${x.getUTCDate()}`);

test('monthly rule projects every due date in the window, from nextRunAt', () => {
  const rule = { nextRunAt: u(2026, 10, 10), startDate: u(2026, 1, 10), endDate: null, frequency: 'MONTHLY' as const };
  assert.deepEqual(iso(projectOccurrenceDates(rule, u(2026, 10, 9), u(2027, 1, 31), u(2026, 10, 8))), ['10/10', '11/10', '12/10', '1/10']);
});

test('window start filters dates but the schedule still walks from nextRunAt', () => {
  const rule = { nextRunAt: u(2026, 10, 10), startDate: u(2026, 1, 1), endDate: null, frequency: 'WEEKLY' as const };
  assert.deepEqual(iso(projectOccurrenceDates(rule, u(2026, 10, 20), u(2026, 11, 1), u(2026, 10, 8))), ['10/24', '10/31']);
});

test('overdue rule starts today (the job dates it today, no backfill)', () => {
  const rule = { nextRunAt: u(2026, 10, 1), startDate: u(2026, 1, 1), endDate: null, frequency: 'MONTHLY' as const };
  assert.deepEqual(iso(projectOccurrenceDates(rule, u(2026, 10, 1), u(2026, 11, 30), u(2026, 10, 8))), ['10/8', '11/8']);
});

test('future startDate and endDate bound the projection', () => {
  const rule = { nextRunAt: u(2026, 10, 1), startDate: u(2026, 12, 5), endDate: u(2027, 1, 20), frequency: 'MONTHLY' as const };
  assert.deepEqual(iso(projectOccurrenceDates(rule, u(2026, 10, 8), u(2027, 6, 1), u(2026, 10, 8))), ['12/5', '1/5']);
});

test('first occurrence is the next due day, null after endDate', () => {
  const rule = { nextRunAt: u(2026, 10, 1), startDate: u(2026, 1, 1), endDate: u(2026, 12, 31), frequency: 'MONTHLY' as const };
  assert.equal(firstOccurrence(rule, u(2026, 10, 8))?.toISOString().slice(0, 10), '2026-10-08');
  assert.equal(firstOccurrence({ ...rule, endDate: u(2026, 10, 5) }, u(2026, 10, 8)), null);
});

test('daily rule is capped', () => {
  const rule = { nextRunAt: u(2026, 10, 8), startDate: u(2026, 1, 1), endDate: null, frequency: 'DAILY' as const };
  assert.equal(projectOccurrenceDates(rule, u(2026, 10, 8), u(2027, 11, 12), u(2026, 10, 8)).length, 400);
});

test('projections endpoint data and early launch keeping the due day', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFinanceFixture('projections', 7);
  const base = { householdId: f.householdId, startDate: d(2026, 1, 1), frequency: 'MONTHLY' as const };
  const light = await prisma.recurringTransaction.create({
    data: { ...base, accountId: f.checking.id, categoryName: 'HOUSING', amount: 180.5, description: 'Luz', nextRunAt: d(2026, 10, 10) },
  });
  await prisma.recurringTransaction.create({
    data: { ...base, accountId: f.checking.id, categoryName: 'SALARY', amount: 5000, description: 'Salário', nextRunAt: d(2026, 10, 25) },
  });
  await prisma.recurringTransaction.create({
    data: { ...base, accountId: f.checking.id, categoryName: 'FOOD', amount: 9, description: 'Pausado', nextRunAt: d(2026, 10, 12), isActive: false },
  });

  try {
    const balanceBefore = (await prisma.account.findUniqueOrThrow({ where: { id: f.checking.id } })).balance.toNumber();
    const items = await getRecurringProjections({ householdId: f.householdId, from: d(2026, 10, 8), to: d(2026, 11, 30) }, d(2026, 10, 8));
    assert.deepEqual(items.map((i) => `${i.date} ${i.description} ${i.type}`), [
      '2026-10-10 Luz EXPENSE',
      '2026-10-25 Salário INCOME',
      '2026-11-10 Luz EXPENSE',
      '2026-11-25 Salário INCOME',
    ]);
    assert.ok(items.every((i) => i.projected === true && i.amount > 0));
    assert.equal(items[0].id, `${light.id}:2026-10-10`);
    // Only the next due date of each rule is launchable (execute always launches nextRunAt).
    assert.deepEqual(items.map((i) => i.isNext), [true, true, false, false]);
    // Read-only: nothing materialized, no balance touched.
    assert.equal(await prisma.transaction.count({ where: { recurringTransactionId: light.id } }), 0);
    assert.equal((await prisma.account.findUniqueOrThrow({ where: { id: f.checking.id } })).balance.toNumber(), balanceBefore);

    // Paid early on the 5th: the transaction is dated the 5th, the next due date stays the 10th.
    const early = await executeRecurringTransaction(light.id, f.householdId, { date: d(2026, 10, 5), paid: true });
    const stored = async () => (await prisma.recurringTransaction.findUniqueOrThrow({ where: { id: light.id } })).nextRunAt;
    assert.ok(early.nextRunAt);
    assert.equal((await stored()).toISOString().slice(0, 10), '2026-11-10');
    const after = await getRecurringProjections({ householdId: f.householdId, from: d(2026, 10, 8), to: d(2026, 11, 30) }, d(2026, 10, 8));
    assert.deepEqual(after.filter((i) => i.recurringTransactionId === light.id).map((i) => i.date), ['2026-11-10']);

    // Launched on (or after) the due date it advances from that date, as the daily job always did.
    await executeRecurringTransaction(light.id, f.householdId, { date: d(2026, 11, 12) });
    assert.equal((await stored()).toISOString().slice(0, 10), '2026-12-12');
  } finally {
    await f.cleanup();
  }
});
