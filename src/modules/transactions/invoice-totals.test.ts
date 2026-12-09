import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFinanceFixture, createFixtureHousehold, testPrisma } from '../../test-support/db.js';
import { isCardCredit, netCardExpenses } from './invoice-totals.js';
import { invoiceDueDate, invoicePeriod, type CalendarRange } from '../../shared/utils/calendar-range.js';

const { computeInvoiceBreakdown } = await import('./invoice-totals.js');

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

test('card credits lower the debt, purchases raise it, rows without category do not count', () => {
  assert.equal(isCardCredit('INCOME', 'FOOD'), true);
  assert.equal(isCardCredit('EXPENSE', 'SALARY'), false);
  assert.equal(
    netCardExpenses([
      { type: 'EXPENSE', categoryName: 'FOOD', amount: 100 },
      { type: 'INCOME', categoryName: 'FOOD', amount: 30 },
      { type: 'EXPENSE', categoryName: null, amount: 999 },
    ]),
    70
  );
});

/** The same math, row by row (kept here as the oracle). */
async function legacyBreakdown(p: {
  accountId: string; householdId: string; cardBalance: number; period: CalendarRange; technicalIdentifier: string;
}) {
  const prisma = await testPrisma();
  const net = (rows: Array<{ type: string; categoryName: string | null; amount: { toNumber(): number } }>) =>
    rows.reduce((sum, t) => {
      if (!t.categoryName) return sum;
      return isCardCredit(t.type, t.categoryName) ? sum - t.amount.toNumber() : sum + t.amount.toNumber();
    }, 0);
  const prefix = `invoice_pay:${p.accountId}:`;
  const previous = await prisma.transaction.findMany({
    where: { accountId: p.accountId, householdId: p.householdId, date: { lt: p.period.gte }, attachmentUrl: { equals: null } },
  });
  // A payment belongs to the invoice its tag names, not to the day it was made.
  const key = (tag: string | null) => {
    const [y, m] = (tag ?? '').split(':').pop()!.split('-').map(Number);
    return y * 12 + m;
  };
  const previousPayments = (await prisma.transaction.findMany({
    where: { householdId: p.householdId, attachmentUrl: { startsWith: prefix } },
  })).filter((t) => key(t.attachmentUrl) < key(p.technicalIdentifier));
  let previousBalance = 0;
  if (previous.length > 0) {
    previousBalance = Math.max(0, net(previous) - previousPayments.reduce((s, t) => s + t.amount.toNumber(), 0));
  } else {
    // Opening debt = balance not explained by any card transaction or payment, of any date.
    const all = await prisma.transaction.findMany({
      where: { accountId: p.accountId, householdId: p.householdId, attachmentUrl: { equals: null } },
    });
    const allPayments = await prisma.transaction.findMany({
      where: { householdId: p.householdId, attachmentUrl: { startsWith: prefix } },
    });
    const sum = (rows: Array<{ amount: { toNumber(): number } }>) => rows.reduce((s, t) => s + t.amount.toNumber(), 0);
    previousBalance = Math.max(0, p.cardBalance - net(all) + sum(allPayments) - sum(previousPayments));
  }
  const current = await prisma.transaction.findMany({
    where: { accountId: p.accountId, householdId: p.householdId, date: p.period, attachmentUrl: { equals: null } },
  });
  const payments = await prisma.transaction.findMany({
    where: { householdId: p.householdId, attachmentUrl: p.technicalIdentifier },
  });
  return {
    previousBalance,
    currentNetExpenses: net(current),
    currentPaymentIds: payments.map((t) => t.id).sort(),
    currentPaymentsTotal: payments.reduce((s, t) => s + t.amount.toNumber(), 0),
  };
}

const close = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-6, `${what}: ${a} vs ${b}`);

test('invoice breakdown from SQL sums matches the row-by-row math for every card and month', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFinanceFixture('invoice', 11);
  try {
    let nonTrivial = 0;
    for (const card of [f.card, f.freshCard, f.emptyCard]) {
      for (let m = 2; m <= 10; m++) {
        const period = invoicePeriod(`2026-${String(m).padStart(2, '0')}`, card.closingDay);
        const params = {
          accountId: card.id,
          householdId: f.householdId,
          cardBalance: card.balance.toNumber(),
          period,
          technicalIdentifier: `invoice_pay:${card.id}:2026-${m - 1}`,
        };
        const expected = await legacyBreakdown(params);
        const actual = await computeInvoiceBreakdown(prisma, params);
        const label = `${card.name} 2026-${m}`;
        close(actual.previousBalance, expected.previousBalance, `${label} previousBalance`);
        close(actual.currentNetExpenses, expected.currentNetExpenses, `${label} currentNetExpenses`);
        close(actual.currentPaymentsTotal, expected.currentPaymentsTotal, `${label} currentPaymentsTotal`);
        assert.deepEqual(actual.currentPayments.map((t) => t.id).sort(), expected.currentPaymentIds, `${label} payments`);
        if (expected.previousBalance > 0 && expected.currentNetExpenses !== 0) nonTrivial++;
      }
    }
    assert.ok(nonTrivial >= 5, 'fixture exercises real balances');
  } finally {
    await f.cleanup();
  }
});

test('installments booked on the balance up front are not read as opening debt', dbTest, async () => {
  const { calculateCreditCardInvoice } = await import('./transactions.service.js');
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('invoice-installments');
  // Today is 1 Oct 2026: the opening debt lands on invoices not yet due, so the clock matters.
  mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 9, 1, 15) });
  try {
    // R$ 40 in 6 installments, first one on 22/11: the balance takes the whole purchase at once.
    const card = await prisma.account.create({
      data: {
        householdId: f.household.id, name: 'Card', type: 'CREDIT', balance: 40, totalBalance: 40, availableBalance: 40,
        creditLimit: 5000, closingDay: 20, dueDay: 28,
      },
    });
    await prisma.transaction.createMany({
      data: Array.from({ length: 6 }, (_, i) => ({
        householdId: f.household.id, accountId: card.id, type: 'EXPENSE' as const, categoryName: 'FOOD',
        amount: i === 0 ? 6.65 : 6.67, date: new Date(Date.UTC(2026, 10 + i, 22)), paid: true,
        installmentId: 'i1', installmentNumber: i + 1, totalInstallments: 6,
      })),
    });
    const invoice = async (month: string) => (await calculateCreditCardInvoice(card.id, month, f.household.id)).data;

    // Invoices before the first installment are empty (they showed the R$ 40 as previous balance).
    for (const month of ['2026-09', '2026-10', '2026-11']) {
      const inv = await invoice(month);
      close(inv.previousBalance, 0, `${month} previousBalance`);
      close(inv.total, 0, `${month} total`);
    }
    // The invoice of the first installment holds that installment only (it showed 33.35 + 6.65).
    const first = await invoice('2026-12');
    close(first.previousBalance, 0, 'first previousBalance');
    close(first.total, 6.65, 'first total');

    // A real opening debt still shows: R$ 100 on the balance that no transaction explains.
    await prisma.account.update({ where: { id: card.id }, data: { balance: 140 } });
    close((await invoice('2026-10')).previousBalance, 100, 'opening debt');
    close((await invoice('2026-12')).total, 106.65, 'opening debt + first installment');
  } finally {
    mock.timers.reset();
    await f.cleanup();
  }
});

test('only closed invoices carry their unpaid debt into a later invoice', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('invoice-carry');
  try {
    const card = await prisma.account.create({
      data: {
        householdId: f.household.id, name: 'Card', type: 'CREDIT', balance: 130, totalBalance: 130, availableBalance: 130,
        creditLimit: 5000, closingDay: 20, dueDay: 28,
      },
    });
    const day = (m: number, d: number) => new Date(Date.UTC(2026, m - 1, d));
    // Today is 1 Oct: the open invoice is October (20 Sep to 19 Oct).
    await prisma.transaction.createMany({
      data: [
        [day(9, 10), 100], // September invoice, closed and unpaid
        [day(9, 25), 10], // October invoice, open
        [day(10, 22), 10], // November
        [day(11, 22), 10], // December
      ].map(([date, amount]) => ({
        householdId: f.household.id, accountId: card.id, type: 'EXPENSE' as const, categoryName: 'FOOD',
        amount: amount as number, date: date as Date, paid: true,
      })),
    });
    const breakdown = (month: string) =>
      computeInvoiceBreakdown(prisma, {
        accountId: card.id, householdId: f.household.id, cardBalance: 130,
        period: invoicePeriod(month, 20), technicalIdentifier: `invoice_pay:${card.id}:x`,
        openInvoiceStart: day(9, 20),
      });
    // The open invoice carries the closed, unpaid one.
    close((await breakdown('2026-10')).previousBalance, 100, 'open invoice');
    // Future invoices carry the same closed debt, not the open invoice nor the ones in between.
    close((await breakdown('2026-11')).previousBalance, 100, 'next invoice');
    close((await breakdown('2026-12')).previousBalance, 100, 'invoice after');
    close((await breakdown('2026-12')).currentNetExpenses, 10, 'its own purchases');
    // Past invoices are untouched.
    close((await breakdown('2026-09')).previousBalance, 0, 'closed invoice');
  } finally {
    await f.cleanup();
  }
});

test('a balance no transaction explains is owed on the next invoice not yet due, never as late', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('invoice-opening-debt');
  try {
    // A card set up with only "what I owe now" (closes on the 14th, due on the 20th).
    const card = await prisma.account.create({
      data: {
        householdId: f.household.id, name: 'Card', type: 'CREDIT', balance: 996.26, totalBalance: 996.26,
        availableBalance: 996.26, creditLimit: 1000, closingDay: 14, dueDay: 20,
      },
    });
    const today = new Date(Date.UTC(2026, 11, 8)); // 8 Dec: November invoice was due 20 Nov
    const breakdown = (month: string) =>
      computeInvoiceBreakdown(prisma, {
        accountId: card.id, householdId: f.household.id, cardBalance: 996.26,
        period: invoicePeriod(month, 14), technicalIdentifier: `invoice_pay:${card.id}:x`,
        openInvoiceStart: new Date(Date.UTC(2026, 10, 14)),
        dueDate: invoiceDueDate(month, 14, 20), today,
      });
    close((await breakdown('2026-11')).previousBalance, 0, 'invoice already due');
    close((await breakdown('2026-12')).previousBalance, 996.26, 'next invoice to fall due');
  } finally {
    await f.cleanup();
  }
});

test('invoice pages cover every transaction exactly once', dbTest, async () => {
  const { calculateCreditCardInvoice } = await import('./transactions.service.js');
  const prisma = await testPrisma();
  const f = await createFinanceFixture('invoice-pages', 13);
  // Many purchases on the same day: the case where a date-only order paginated unstably.
  await prisma.transaction.createMany({
    data: Array.from({ length: 30 }, (_, i) => ({
      householdId: f.householdId, accountId: f.card.id, type: 'EXPENSE' as const, categoryName: 'FOOD',
      amount: 1 + i, date: new Date(Date.UTC(2026, 7, 20)), paid: false,
    })),
  });
  try {
    const seen: string[] = [];
    let cursor: string | undefined;
    let total = 0;
    do {
      const page = await calculateCreditCardInvoice(f.card.id, '2026-09', f.householdId, { limit: 7, cursor });
      seen.push(...page.data.invoiceTransactions.map((t) => t.id));
      total = page.pagination.total;
      cursor = page.pagination.nextCursor ?? undefined;
    } while (cursor);
    assert.equal(new Set(seen).size, seen.length, 'no repeats');
    assert.equal(seen.length, total, 'nothing skipped');
  } finally {
    await f.cleanup();
  }
});

test('an invoice paid after it closed is paid, and its debt does not roll into the next one (fdbk #166)', dbTest, async () => {
  const { calculateCreditCardInvoice } = await import('./transactions.service.js');
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('invoice-late-payment');
  try {
    // Closes on the 9th: invoice 2026-09 = 9/ago..8/set, invoice 2026-10 = 9/set..8/out.
    const card = await prisma.account.create({
      data: {
        householdId: f.household.id, name: 'Card', type: 'CREDIT', balance: 150, totalBalance: 150, availableBalance: 4850,
        creditLimit: 5000, closingDay: 9, dueDay: 16,
      },
    });
    const checking = await prisma.account.create({
      data: { householdId: f.household.id, name: 'Checking', type: 'CHECKING', balance: 1000, totalBalance: 1000, availableBalance: 1000 },
    });
    const purchase = (amount: number, date: Date) => ({
      householdId: f.household.id, accountId: card.id, type: 'EXPENSE' as const, categoryName: 'FOOD', amount, date, paid: true,
    });
    await prisma.transaction.createMany({
      data: [
        purchase(100, new Date(Date.UTC(2026, 7, 20))), // invoice 2026-09
        purchase(150, new Date(Date.UTC(2026, 8, 20))), // invoice 2026-10
        {
          // September invoice paid in full on 12/set, inside October's period.
          householdId: f.household.id, accountId: checking.id, type: 'EXPENSE' as const, categoryName: 'OTHER_EXPENSES',
          amount: 100, date: new Date(Date.UTC(2026, 8, 12)), paid: true,
          attachmentUrl: `invoice_pay:${card.id}:2026-8`,
        },
      ],
    });
    const invoice = async (month: string) => (await calculateCreditCardInvoice(card.id, month, f.household.id)).data;

    const september = await invoice('2026-09');
    assert.equal(september.isPaid, true, 'september is paid');
    close(september.total, 0, 'september total');

    const october = await invoice('2026-10');
    close(october.previousBalance, 0, 'october previousBalance');
    close(october.total, 150, 'october total');
    assert.equal(october.paymentTransactions.length, 0, 'the september payment is not listed as october\'s');
  } finally {
    await f.cleanup();
  }
});
