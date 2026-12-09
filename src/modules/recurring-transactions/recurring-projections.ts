/**
 * Projected (not yet materialized) occurrences of recurring transactions (fdbk #116).
 *
 * A recurrence is only a rule: the daily job creates the real transaction on `nextRunAt`. People
 * still want to see the upcoming ones ahead of time ("a luz vence dia 10") without them touching any
 * balance, so this computes the dates the job WILL use, read-only. Nothing here writes.
 *
 * Mirrors `processDueRecurringTransactions`:
 * - the job dates an overdue recurrence today and never backfills, so the first projected date is
 *   max(nextRunAt, startDate, today);
 * - every next date follows `calculateNextRunDate` (same calendar arithmetic, roll-overs included);
 * - nothing after `endDate`.
 */
import { prisma } from '../../shared/db/prisma.js';
import { getCategoriesByType, CategoryType, TransactionType } from '../../shared/enums/index.js';
import { isCustomCategoryName, toCustomCategoryId } from '../../shared/utils/categoryHelpers.js';
import type { RecurrenceFrequencyValue } from './recurring-transactions.service.js';

/** Safety cap per recurrence (a daily rule over the max 400-day window). */
export const MAX_OCCURRENCES_PER_RULE = 400;

export interface ProjectionRule {
  nextRunAt: Date;
  startDate: Date;
  endDate: Date | null;
  frequency: RecurrenceFrequencyValue;
}

/** Calendar day of a `@db.Date` column (Prisma returns it as UTC midnight). */
function dbDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** Calendar day of a server-local date (query params via localDateSchema, "today"). */
function localDay(d: Date): Date {
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
}

/** `calculateNextRunDate` on UTC calendar days: same steps and month roll-overs, no fuso involved. */
function nextDay(day: Date, frequency: RecurrenceFrequencyValue): Date {
  const next = new Date(day);
  switch (frequency) {
    case 'DAILY':
      next.setUTCDate(next.getUTCDate() + 1);
      break;
    case 'WEEKLY':
      next.setUTCDate(next.getUTCDate() + 7);
      break;
    case 'BIWEEKLY':
      next.setUTCDate(next.getUTCDate() + 14);
      break;
    case 'MONTHLY':
      next.setUTCMonth(next.getUTCMonth() + 1);
      break;
    case 'YEARLY':
      next.setUTCFullYear(next.getUTCFullYear() + 1);
      break;
  }
  return next;
}

/** The rule's next due day (what the daily job will date it), or null when past its endDate. */
export function firstOccurrence(rule: ProjectionRule, today: Date): Date | null {
  let day = rule.nextRunAt;
  for (const floor of [rule.startDate, today]) {
    if (day < floor) day = floor;
  }
  return rule.endDate && day > rule.endDate ? null : day;
}

/**
 * Occurrence days of `rule` inside [from, to], as the daily job would create them. Pure; every
 * argument is a calendar day at UTC midnight.
 */
export function projectOccurrenceDates(rule: ProjectionRule, from: Date, to: Date, today: Date): Date[] {
  let cursor = firstOccurrence(rule, today);
  if (!cursor) return [];

  const dates: Date[] = [];
  for (let i = 0; i < MAX_OCCURRENCES_PER_RULE * 4 && cursor <= to; i++) {
    if (rule.endDate && cursor > rule.endDate) break;
    if (cursor >= from) {
      dates.push(cursor);
      if (dates.length >= MAX_OCCURRENCES_PER_RULE) break;
    }
    cursor = nextDay(cursor, rule.frequency);
  }
  return dates;
}

function dateOnly(day: Date): string {
  return day.toISOString().slice(0, 10);
}

/**
 * Projected occurrences of the household's active recurrences between `from` and `to` (inclusive),
 * sorted by date. Each item looks like a transaction (same field names) plus `projected: true` and
 * the rule id, so clients can list it beside real ones without counting it in any total.
 */
export async function getRecurringProjections(
  query: { householdId: string; from: Date; to: Date },
  today: Date = new Date()
) {
  const rules = await prisma.recurringTransaction.findMany({
    where: { householdId: query.householdId, isActive: true },
    include: { account: { select: { id: true, name: true, type: true } } },
  });
  if (rules.length === 0) return [];

  // Income vs expense, same rule as executeRecurringTransaction (custom categories carry a type).
  const customIds = [...new Set(rules.map((r) => r.categoryName).filter(isCustomCategoryName).map((n) => toCustomCategoryId(n)!))];
  const customTypes = new Map(
    customIds.length === 0
      ? []
      : (
          await prisma.category.findMany({
            where: { id: { in: customIds }, householdId: query.householdId },
            select: { id: true, type: true },
          })
        ).map((c) => [c.id, c.type])
  );
  const incomeCategories = new Set<string>(getCategoriesByType(CategoryType.INCOME));
  const isIncome = (categoryName: string) =>
    isCustomCategoryName(categoryName)
      ? customTypes.get(toCustomCategoryId(categoryName)!) === CategoryType.INCOME
      : incomeCategories.has(categoryName);

  const items = rules.flatMap((rule) => {
    const type = isIncome(rule.categoryName) ? TransactionType.INCOME : TransactionType.EXPENSE;
    const ruleDays: ProjectionRule = {
      nextRunAt: dbDay(rule.nextRunAt),
      startDate: dbDay(rule.startDate),
      endDate: rule.endDate ? dbDay(rule.endDate) : null,
      frequency: rule.frequency,
    };
    const days = projectOccurrenceDates(
      ruleDays,
      localDay(query.from),
      localDay(query.to),
      localDay(today)
    );
    // The first projected day is the rule's next due date: the only occurrence that
    // POST /:id/execute launches, so clients offer "launch now" on that one only.
    const dueDay = firstOccurrence(ruleDays, localDay(today));
    return days.map((date) => {
      const day = dateOnly(date);
      return {
        id: `${rule.id}:${day}`,
        projected: true as const,
        isNext: dueDay !== null && date.getTime() === dueDay.getTime(),
        recurringTransactionId: rule.id,
        date: day,
        type,
        amount: rule.amount.toNumber(),
        categoryName: rule.categoryName,
        description: rule.description || null,
        accountId: rule.accountId,
        account: rule.account,
        frequency: rule.frequency,
      };
    });
  });

  return items.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}
