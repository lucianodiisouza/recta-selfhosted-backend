/**
 * Pure helpers for the dashboard's monthly income/expense series (monthly comparison and
 * balance evolution). The database does the grouping; these build the month window and
 * turn grouped rows into the ordered, zero-filled series the overview returns.
 *
 * Months are calendar months of the stored transaction date. `transactions.date` is a
 * DATE (clients send UTC-midnight calendar dates), so the month is simply its YYYY-MM,
 * independent of the server or database session time zone.
 */

export interface MonthlyTotals {
  month: string; // YYYY-MM
  income: number;
  expense: number;
}

/** One grouped row: sums for a (month, type) pair, as returned by the aggregate query. */
export interface MonthlyTypeSumRow {
  month: string; // YYYY-MM
  type: string; // TransactionType
  /** SUM(amount): income is summed signed, as before. */
  total: string | number;
  /** SUM(ABS(amount)): expenses are summed as absolute values, as before. */
  absTotal: string | number;
}

function formatMonth(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, '0')}`;
}

/** The `months` calendar months ending at (and including) `currentMonth`, oldest first. */
export function monthWindow(currentMonth: string, months: number): string[] {
  const [year, monthNum] = currentMonth.split('-').map(Number);
  const result: string[] = [];

  for (let i = months - 1; i >= 0; i--) {
    let targetYear = year;
    let targetMonth = monthNum - i;
    while (targetMonth <= 0) {
      targetMonth += 12;
      targetYear -= 1;
    }
    result.push(formatMonth(targetYear, targetMonth));
  }

  return result;
}

/**
 * Half-open calendar-date range [start, endExclusive) covering the window, as YYYY-MM-DD
 * strings to compare against the DATE column directly.
 */
export function monthWindowDateRange(currentMonth: string, months: number): { start: string; endExclusive: string } {
  const window = monthWindow(currentMonth, months);
  const [year, monthNum] = currentMonth.split('-').map(Number);
  const next = monthNum === 12 ? formatMonth(year + 1, 1) : formatMonth(year, monthNum + 1);
  return { start: `${window[0]}-01`, endExclusive: `${next}-01` };
}

function toNumber(value: string | number): number {
  return typeof value === 'number' ? value : parseFloat(value);
}

/**
 * Ordered, zero-filled series for the window. INCOME adds the signed sum, EXPENSE the
 * absolute sum; every other type (TRANSFER, ALLOCATION) and months outside the window
 * are ignored.
 */
export function bucketMonthlyTotals(
  rows: MonthlyTypeSumRow[],
  currentMonth: string,
  months: number
): MonthlyTotals[] {
  const byMonth = new Map<string, MonthlyTotals>(
    monthWindow(currentMonth, months).map((month) => [month, { month, income: 0, expense: 0 }])
  );

  for (const row of rows) {
    const bucket = byMonth.get(row.month);
    if (!bucket) continue;
    if (row.type === 'INCOME') {
      bucket.income += toNumber(row.total);
    } else if (row.type === 'EXPENSE') {
      bucket.expense += toNumber(row.absTotal);
    }
  }

  return Array.from(byMonth.values());
}
