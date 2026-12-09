/**
 * Calendar-date ranges for DATE columns (transactions.date, budgets.month...).
 *
 * Those columns hold plain calendar dates, which Prisma writes and reads as UTC midnight, and a
 * Date bound compared against them is cast to a date (its UTC day). A bound like "last day of
 * the month, 23:59:59.999 in America/Sao_Paulo" is already the next day in UTC, so it pulled the
 * 1st of the following month into the range. Every range here is half-open, [gte, lt), with both
 * bounds at UTC midnight: the result does not depend on the process or database time zone.
 */

export interface CalendarRange {
  /** First day in the range (UTC midnight). */
  gte: Date;
  /** First day after the range (UTC midnight), exclusive. */
  lt: Date;
}

/** UTC midnight of a calendar day. Month is 1-based; out-of-range days roll over like Date. */
export function calendarDay(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month - 1, day));
}

/**
 * The calendar day of a date value: its UTC day. Right both for dates read from a DATE column
 * (UTC midnight) and for request dates parsed as local midnight in UTC-3 (03:00 UTC, same day).
 */
export function calendarParts(date: Date): { year: number; month: number; day: number } {
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

function parseMonth(month: string): { year: number; month: number } {
  const [year, monthNum] = month.split('-').map(Number);
  return { year: year!, month: monthNum! };
}

/** Days of a calendar month (`YYYY-MM`): from the 1st to the 1st of the next month, exclusive. */
export function monthRange(month: string): CalendarRange {
  const { year, month: m } = parseMonth(month);
  return { gte: calendarDay(year, m, 1), lt: calendarDay(year, m + 1, 1) };
}

/** `YYYY-MM` of the month before. */
export function previousMonth(month: string): string {
  const { year, month: m } = parseMonth(month);
  return m === 1 ? `${year - 1}-12` : `${year}-${String(m - 1).padStart(2, '0')}`;
}

/**
 * Purchase period of a card invoice (`YYYY-MM`, the month the invoice closes in).
 *
 * With a closing day, it runs from the closing day of the previous month up to the day before
 * the closing day of the invoice month: closing on the 7th, the 2024-02 invoice takes 7 Jan to
 * 6 Feb, and a purchase on the closing day opens the next invoice. A closing day past the end of
 * a short month rolls over into the next one (31 in February is 3 March), the same way on both
 * sides, so consecutive invoices still meet without gaps or overlaps. Without a closing day the
 * invoice is the calendar month.
 */
export function invoicePeriod(month: string, closingDay: number | null | undefined): CalendarRange {
  if (!closingDay) return monthRange(month);
  const { year, month: m } = parseMonth(month);
  return { gte: calendarDay(year, m - 1, closingDay), lt: calendarDay(year, m, closingDay) };
}

/**
 * Due date of a card invoice (`YYYY-MM`, the month it closes in), at UTC midnight. A due day on or
 * before the closing day falls in the next month; a due day past the end of a short month is its
 * last day. Null without a due day.
 */
export function invoiceDueDate(
  month: string,
  closingDay: number | null | undefined,
  dueDay: number | null | undefined
): Date | null {
  if (!dueDay) return null;
  const { year, month: m } = parseMonth(month);
  const dueMonth = closingDay && dueDay <= closingDay ? m + 1 : m;
  const lastDay = calendarDay(year, dueMonth + 1, 0).getUTCDate();
  return calendarDay(year, dueMonth, Math.min(dueDay, lastDay));
}

/**
 * First day of the invoice that is still open on `today`: everything before it belongs to
 * invoices that already closed. Same closing-day rule as invoicePeriod.
 */
export function openInvoiceStart(today: Date, closingDay: number | null | undefined): Date {
  const { year, month, day } = calendarParts(today);
  const todayDay = calendarDay(year, month, day);
  if (!closingDay) return calendarDay(year, month, 1);
  const thisClosing = calendarDay(year, month, closingDay);
  return todayDay >= thisClosing ? thisClosing : calendarDay(year, month - 1, closingDay);
}

/** Prisma/SQL date filter: a month is half-open, a custom startDate/endDate range is inclusive. */
export type DateFilter = { gte?: Date; lt?: Date; lte?: Date };

/**
 * Date filter of a list/summary query: `month` wins; otherwise the optional custom range, whose
 * endDate is a calendar day and stays inclusive. Undefined when nothing restricts the dates.
 */
export function periodDateFilter(month?: string, startDate?: Date, endDate?: Date): DateFilter | undefined {
  if (month) return monthRange(month);
  if (!startDate && !endDate) return undefined;
  return { ...(startDate && { gte: startDate }), ...(endDate && { lte: endDate }) };
}

/** `YYYY-MM` shifted by `delta` months. */
export function addMonthsToMonth(month: string, delta: number): string {
  const { year, month: m } = parseMonth(month);
  const d = new Date(Date.UTC(year, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * The invoice (`YYYY-MM`) a card purchase made on `date` falls in: the inverse of invoicePeriod,
 * with the same rollover rule for closing days past the end of a short month.
 */
export function invoiceMonthOf(date: Date, closingDay: number | null | undefined): string {
  const { year, month, day } = calendarParts(date);
  const purchaseDay = calendarDay(year, month, day);
  const own = `${year}-${String(month).padStart(2, '0')}`;
  if (!closingDay) return own;
  // With rollover the invoice can be one month before or up to two months after the calendar month.
  for (const delta of [-1, 0, 1, 2]) {
    const candidate = addMonthsToMonth(own, delta);
    const { gte, lt } = invoicePeriod(candidate, closingDay);
    if (purchaseDay >= gte && purchaseDay < lt) return candidate;
  }
  return own;
}

/**
 * Dates of the installments of one card purchase, one per invoice (fdbk #221).
 *
 * The clients date installment k as "purchase date + k months" with the day clamped to the
 * month's length (31 Jan, 28 Feb, 31 Mar...), while a closing day of 29–31 rolls over into the
 * next month. With closing day 30, installments 1 and 2 both landed in the February invoice and
 * March got none. Installment k now belongs to the invoice of the first installment + k: a date
 * that falls outside that invoice is moved to its nearest day inside it.
 *
 * `rows` are the installments of one purchase (any order); returns their dates in the same order.
 */
export function alignInstallmentDates(
  rows: { date: Date; installmentNumber: number }[],
  closingDay: number | null | undefined
): Date[] {
  if (!closingDay || rows.length < 2) return rows.map((r) => r.date);
  const first = rows.reduce((a, b) => (b.installmentNumber < a.installmentNumber ? b : a));
  const firstInvoice = invoiceMonthOf(first.date, closingDay);
  const DAY = 24 * 60 * 60 * 1000;
  return rows.map((r) => {
    const target = addMonthsToMonth(firstInvoice, r.installmentNumber - first.installmentNumber);
    if (invoiceMonthOf(r.date, closingDay) === target) return r.date;
    const { gte, lt } = invoicePeriod(target, closingDay);
    const { year, month, day } = calendarParts(r.date);
    const purchaseDay = calendarDay(year, month, day);
    return purchaseDay < gte ? gte : new Date(lt.getTime() - DAY);
  });
}
