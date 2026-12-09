import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alignInstallmentDates, calendarParts, invoiceDueDate, invoiceMonthOf, invoicePeriod, openInvoiceStart, monthRange, periodDateFilter, previousMonth } from './calendar-range.js';

const iso = (r: { gte: Date; lt: Date }) => [r.gte.toISOString().slice(0, 10), r.lt.toISOString().slice(0, 10)];

test('a month is [1st, 1st of the next month) at UTC midnight, across the year end', () => {
  assert.deepEqual(iso(monthRange('2026-09')), ['2026-09-01', '2026-10-01']);
  assert.deepEqual(iso(monthRange('2026-12')), ['2026-12-01', '2027-01-01']);
  assert.equal(monthRange('2026-09').gte.toISOString(), '2026-09-01T00:00:00.000Z');
  assert.equal(previousMonth('2026-01'), '2025-12');
  assert.equal(previousMonth('2026-10'), '2026-09');
});

test('an invoice runs from the previous closing day up to the day before this one', () => {
  assert.deepEqual(iso(invoicePeriod('2026-10', 7)), ['2026-09-07', '2026-10-07']);
  assert.deepEqual(iso(invoicePeriod('2026-01', 7)), ['2025-12-07', '2026-01-07']);
  assert.deepEqual(iso(invoicePeriod('2026-10', null)), ['2026-10-01', '2026-11-01']);
  // Consecutive invoices meet without gaps or overlaps, even when the closing day overflows.
  for (const closing of [1, 7, 28, 29, 30, 31]) {
    for (let m = 1; m < 12; m++) {
      const a = invoicePeriod(`2026-${String(m).padStart(2, '0')}`, closing);
      const b = invoicePeriod(`2026-${String(m + 1).padStart(2, '0')}`, closing);
      assert.equal(a.lt.getTime(), b.gte.getTime(), `closing ${closing}, month ${m}`);
      assert.ok(a.gte < a.lt);
    }
  }
});

test('the calendar day of a date is its UTC day (UTC midnight and UTC-3 local midnight alike)', () => {
  assert.deepEqual(calendarParts(new Date('2026-10-01T00:00:00Z')), { year: 2026, month: 10, day: 1 });
  assert.deepEqual(calendarParts(new Date('2026-10-01T03:00:00Z')), { year: 2026, month: 10, day: 1 });
});

test('a custom range keeps its end day inclusive; a month wins over it', () => {
  const start = new Date('2026-09-10T00:00:00Z');
  const end = new Date('2026-09-20T00:00:00Z');
  assert.deepEqual(periodDateFilter(undefined, start, end), { gte: start, lte: end });
  assert.deepEqual(periodDateFilter('2026-09', start, end), monthRange('2026-09'));
  assert.equal(periodDateFilter(), undefined);
});

test('the open invoice starts on the last closing day reached', () => {
  const day = (d: Date) => d.toISOString().slice(0, 10);
  assert.equal(day(openInvoiceStart(new Date('2026-10-01T15:00:00Z'), 20)), '2026-09-20');
  assert.equal(day(openInvoiceStart(new Date('2026-10-20T00:00:00Z'), 20)), '2026-10-20');
  assert.equal(day(openInvoiceStart(new Date('2026-01-05T00:00:00Z'), 20)), '2025-12-20');
  assert.equal(day(openInvoiceStart(new Date('2026-10-17T00:00:00Z'), null)), '2026-10-01');
});

test('a purchase falls in the invoice whose period contains it (inverse of invoicePeriod)', () => {
  const d = (s: string) => new Date(`${s}T00:00:00Z`);
  assert.equal(invoiceMonthOf(d('2026-01-06'), 7), '2026-01');
  assert.equal(invoiceMonthOf(d('2026-01-07'), 7), '2026-02'); // the closing day opens the next invoice
  assert.equal(invoiceMonthOf(d('2026-12-20'), 7), '2027-01');
  assert.equal(invoiceMonthOf(d('2026-03-01'), 31), '2026-02'); // Feb invoice runs to "31 Feb" = 3 Mar
  assert.equal(invoiceMonthOf(d('2026-11-15'), null), '2026-11');
  // Every day of the year round-trips through invoicePeriod, for every closing day.
  for (const closing of [1, 7, 15, 28, 29, 30, 31]) {
    for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2027, 0, 1); t += 86_400_000) {
      const day = new Date(t);
      const { gte, lt } = invoicePeriod(invoiceMonthOf(day, closing), closing);
      assert.ok(day >= gte && day < lt, `closing ${closing}, ${day.toISOString().slice(0, 10)}`);
    }
  }
});

test('installments of one purchase land one per invoice, even with a closing day of 29–31 (fdbk #221)', () => {
  const d = (s: string) => new Date(`${s}T00:00:00Z`);
  // What the clients send: purchase date + k months, day clamped to the month's length.
  const rows = [
    { date: d('2026-01-31'), installmentNumber: 1 },
    { date: d('2026-02-28'), installmentNumber: 2 },
    { date: d('2026-03-31'), installmentNumber: 3 },
    { date: d('2026-04-30'), installmentNumber: 4 },
  ];
  const aligned = alignInstallmentDates(rows, 30);
  assert.deepEqual(aligned.map((x) => invoiceMonthOf(x, 30)), ['2026-02', '2026-03', '2026-04', '2026-05']);
  assert.equal(aligned[0]!.toISOString().slice(0, 10), '2026-01-31'); // the first one never moves
  // Without the fix, installments 1 and 2 shared the February invoice.
  assert.deepEqual(rows.map((r) => invoiceMonthOf(r.date, 30)), ['2026-02', '2026-02', '2026-04', '2026-05']);
  // Already-correct dates are kept as they are, and a card with no closing day is left alone.
  const fine = [{ date: d('2026-01-10'), installmentNumber: 1 }, { date: d('2026-02-10'), installmentNumber: 2 }];
  assert.deepEqual(alignInstallmentDates(fine, 7), fine.map((r) => r.date));
  assert.deepEqual(alignInstallmentDates(rows, null), rows.map((r) => r.date));
});

test('an invoice is due in its closing month, or the next one when the due day is not after closing', () => {
  const day = (d: Date | null) => d?.toISOString().slice(0, 10) ?? null;
  assert.equal(day(invoiceDueDate('2026-12', 14, 20)), '2026-12-20');
  assert.equal(day(invoiceDueDate('2026-12', 20, 5)), '2027-01-05');
  assert.equal(day(invoiceDueDate('2026-01', 25, 31)), '2026-01-31');
  assert.equal(day(invoiceDueDate('2026-01', 31, 30)), '2026-02-28'); // short month: last day
  assert.equal(day(invoiceDueDate('2026-11', null, 10)), '2026-11-10');
  assert.equal(invoiceDueDate('2026-11', 14, null), null);
});
