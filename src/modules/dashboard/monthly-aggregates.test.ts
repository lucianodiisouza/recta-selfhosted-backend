import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bucketMonthlyTotals,
  monthWindow,
  monthWindowDateRange,
  type MonthlyTotals,
  type MonthlyTypeSumRow,
} from './monthly-aggregates.js';

interface Tx {
  date: Date; // UTC midnight of the calendar date, as stored
  type: 'INCOME' | 'EXPENSE' | 'TRANSFER' | 'ALLOCATION';
  amount: number;
  accountId: string | null;
}

const CARD = 'card-1';
const BANK = 'bank-1';
const cards = new Set([CARD]);

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

/**
 * The previous implementation: one load per month of the window, then summed in JS.
 * Month bounds are the stored calendar dates (a server running in UTC).
 *
 * One deliberate difference is not modeled: the old Prisma filter
 * `NOT: { accountId: { in: cardIds } }` also dropped rows with a NULL account (deleted
 * account) whenever the household had a card, while the summary card and heatmap count
 * them. The grouped query counts them everywhere, so this reference does too.
 */
function oldMonthlyAggregates(txs: Tx[], months: number, currentMonth: string, creditCardIds: Set<string>): MonthlyTotals[] {
  const [year, monthNum] = currentMonth.split('-').map(Number);
  const results: MonthlyTotals[] = [];
  for (let i = months - 1; i >= 0; i--) {
    let targetYear = year;
    let targetMonth = monthNum - i;
    while (targetMonth <= 0) {
      targetMonth += 12;
      targetYear -= 1;
    }
    const monthStr = `${targetYear}-${String(targetMonth).padStart(2, '0')}`;
    const start = Date.UTC(targetYear, targetMonth - 1, 1);
    const end = Date.UTC(targetYear, targetMonth, 0, 23, 59, 59, 999);

    let income = 0;
    let expense = 0;
    for (const t of txs) {
      const time = t.date.getTime();
      if (time < start || time > end) continue;
      if (t.accountId && creditCardIds.has(t.accountId)) continue;
      if (t.type === 'TRANSFER' || t.type === 'ALLOCATION') continue;
      if (t.type === 'INCOME') income += t.amount;
      else if (t.type === 'EXPENSE') expense += Math.abs(t.amount);
    }
    results.push({ month: monthStr, income, expense });
  }
  return results;
}

/** What the grouped SQL returns for these rows: SUMs per (YYYY-MM of the date, type). */
function groupLikeSql(txs: Tx[], currentMonth: string, months: number, creditCardIds: Set<string>): MonthlyTypeSumRow[] {
  const { start, endExclusive } = monthWindowDateRange(currentMonth, months);
  const groups = new Map<string, MonthlyTypeSumRow>();
  for (const t of txs) {
    const day = t.date.toISOString().slice(0, 10);
    if (day < start || day >= endExclusive) continue;
    if (t.type !== 'INCOME' && t.type !== 'EXPENSE') continue;
    if (t.accountId !== null && creditCardIds.has(t.accountId)) continue;
    const month = day.slice(0, 7);
    const key = `${month}|${t.type}`;
    const row = groups.get(key) ?? { month, type: t.type, total: 0, absTotal: 0 };
    row.total = Number(row.total) + t.amount;
    row.absTotal = Number(row.absTotal) + Math.abs(t.amount);
    groups.set(key, row);
  }
  // The query returns decimals as text.
  return Array.from(groups.values()).map((r) => ({ ...r, total: String(r.total), absTotal: String(r.absTotal) }));
}

function assertSeriesClose(actual: MonthlyTotals[], expected: MonthlyTotals[]) {
  assert.deepEqual(actual.map((m) => m.month), expected.map((m) => m.month));
  for (let i = 0; i < expected.length; i++) {
    assert.ok(Math.abs(actual[i].income - expected[i].income) < 1e-6, `income ${expected[i].month}`);
    assert.ok(Math.abs(actual[i].expense - expected[i].expense) < 1e-6, `expense ${expected[i].month}`);
  }
}

const fixture: Tx[] = [
  // Year boundary and month edges (first/last calendar day)
  { date: d('2025-10-01'), type: 'INCOME', amount: 5000, accountId: BANK },
  { date: d('2025-10-31'), type: 'EXPENSE', amount: 120.5, accountId: BANK },
  { date: d('2025-12-31'), type: 'EXPENSE', amount: -80.25, accountId: BANK }, // negative stored expense counts as abs
  { date: d('2026-01-01'), type: 'INCOME', amount: 5000, accountId: BANK },
  { date: d('2026-01-15'), type: 'EXPENSE', amount: 300, accountId: CARD }, // credit card: excluded
  { date: d('2026-01-20'), type: 'TRANSFER', amount: 1000, accountId: null },
  { date: d('2026-02-10'), type: 'ALLOCATION', amount: 400, accountId: BANK },
  { date: d('2026-02-28'), type: 'EXPENSE', amount: 99.99, accountId: BANK },
  { date: d('2026-03-05'), type: 'INCOME', amount: -50, accountId: BANK }, // income summed signed
  { date: d('2026-03-05'), type: 'EXPENSE', amount: 10.1, accountId: null }, // deleted account: counts
  { date: d('2026-05-31'), type: 'EXPENSE', amount: 0.1, accountId: BANK },
  { date: d('2026-05-31'), type: 'EXPENSE', amount: 0.2, accountId: BANK },
  { date: d('2026-09-01'), type: 'INCOME', amount: 7000, accountId: BANK },
  { date: d('2026-09-30'), type: 'EXPENSE', amount: 2500, accountId: BANK },
  // Outside the 12-month window ending 2026-09
  { date: d('2025-09-30'), type: 'INCOME', amount: 999, accountId: BANK },
  { date: d('2026-10-01'), type: 'EXPENSE', amount: 999, accountId: BANK },
];

test('12-month series matches the per-month implementation', () => {
  const expected = oldMonthlyAggregates(fixture, 12, '2026-09', cards);
  const actual = bucketMonthlyTotals(groupLikeSql(fixture, '2026-09', 12, cards), '2026-09', 12);
  assertSeriesClose(actual, expected);
  assert.equal(actual[0].month, '2025-10');
  assert.equal(actual[11].month, '2026-09');
});

test('the last 6 of the 12-month series equal the old 6-month series', () => {
  const expected = oldMonthlyAggregates(fixture, 6, '2026-09', cards);
  const actual12 = bucketMonthlyTotals(groupLikeSql(fixture, '2026-09', 12, cards), '2026-09', 12);
  assertSeriesClose(actual12.slice(-6), expected);
});

test('matches across other anchor months, including across the year boundary', () => {
  for (const month of ['2026-01', '2026-02', '2025-12', '2026-06']) {
    for (const months of [6, 12]) {
      const expected = oldMonthlyAggregates(fixture, months, month, cards);
      const actual = bucketMonthlyTotals(groupLikeSql(fixture, month, months, cards), month, months);
      assertSeriesClose(actual, expected);
    }
  }
});

test('with no credit cards nothing is excluded by account', () => {
  const expected = oldMonthlyAggregates(fixture, 12, '2026-09', new Set());
  const actual = bucketMonthlyTotals(groupLikeSql(fixture, '2026-09', 12, new Set()), '2026-09', 12);
  assertSeriesClose(actual, expected);
  assert.equal(actual.find((m) => m.month === '2026-01')!.expense, 300);
});

test('month window and date range', () => {
  assert.deepEqual(monthWindow('2026-02', 4), ['2025-11', '2025-12', '2026-01', '2026-02']);
  assert.deepEqual(monthWindowDateRange('2026-09', 12), { start: '2025-10-01', endExclusive: '2026-10-01' });
  assert.deepEqual(monthWindowDateRange('2026-12', 6), { start: '2026-07-01', endExclusive: '2027-01-01' });
  assert.deepEqual(monthWindowDateRange('2026-01', 1), { start: '2026-01-01', endExclusive: '2026-02-01' });
});

test('bucketing zero-fills empty months and ignores other types and out-of-window rows', () => {
  const rows: MonthlyTypeSumRow[] = [
    { month: '2026-08', type: 'INCOME', total: '100.50', absTotal: '100.50' },
    { month: '2026-08', type: 'EXPENSE', total: '-20.00', absTotal: '20.00' },
    { month: '2026-08', type: 'TRANSFER', total: '1000', absTotal: '1000' },
    { month: '2026-01', type: 'INCOME', total: '999', absTotal: '999' },
  ];
  assert.deepEqual(bucketMonthlyTotals(rows, '2026-09', 3), [
    { month: '2026-07', income: 0, expense: 0 },
    { month: '2026-08', income: 100.5, expense: 20 },
    { month: '2026-09', income: 0, expense: 0 },
  ]);
});
