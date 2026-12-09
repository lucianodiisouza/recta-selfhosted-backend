/**
 * Financial health: "how am I doing and what can I still spend", a realistic monthly plan built
 * from real history, and statement import helpers. Read-only except `applyPlan`.
 */
import { createHash } from 'node:crypto';
import { prisma } from '../../shared/db/prisma.js';
import { today as todayString } from '../../shared/utils/date.js';
import { isInvoicePayment } from '../transactions/invoice-payment.js';
import { calculateCreditCardInvoice } from '../transactions/transactions.service.js';
import { getRecurringProjections } from '../recurring-transactions/recurring-projections.js';
import { CategoryType, getCategoriesByType } from '../../shared/enums/index.js';
import { isCustomCategoryName } from '../../shared/utils/categoryHelpers.js';
import { BadRequestError } from '../../shared/errors/index.js';
import {
  addDays,
  addMonths,
  daysBetween,
  daysInMonth,
  descriptionKey,
  descriptionKeys,
  horizonEnd,
  keywordCategory,
  lastDayOfMonth,
  looksLikeBetting,
  mean,
  median,
  monthOf,
  projectCash,
  projectCategory,
  round2,
  spendingKind,
  suggestBudgets,
  type CashEvent,
  type CategoryHistory,
  type Day,
} from './health-math.js';

const LIQUID_TYPES = new Set(['CHECKING', 'CASH', 'SAVINGS']);
const INCOME_CATEGORIES = new Set<string>(getCategoriesByType(CategoryType.INCOME));

const dbDay = (d: Date): Day => d.toISOString().slice(0, 10);
/** Local midnight of a day (what localDateSchema produces for query params). */
const localDate = (day: Day): Date => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y!, m! - 1, d!);
};
/** UTC midnight of a day (how DATE columns are compared). */
const utcDate = (day: Day): Date => new Date(`${day}T00:00:00Z`);

async function householdAccounts(householdId: string) {
  return prisma.account.findMany({
    where: { householdId, isActive: true, status: 'ACTIVE' },
    select: {
      id: true, name: true, type: true, availableBalance: true, excludeFromTotal: true,
      closingDay: true, dueDay: true, color: true,
    },
  });
}

async function customCategories(householdId: string) {
  const rows = await prisma.category.findMany({
    where: { householdId },
    select: { id: true, name: true, type: true, color: true },
  });
  return rows.map((c) => ({ ...c, categoryName: `CUSTOM:${c.id}` }));
}

/** Categories the household keeps out of the month plan and its spending alerts. */
export async function planExclusions(householdId: string): Promise<Set<string>> {
  const row = await prisma.household.findUnique({ where: { id: householdId }, select: { planExcludedCategories: true } });
  const list = Array.isArray(row?.planExcludedCategories) ? row!.planExcludedCategories : [];
  return new Set(list.filter((c): c is string => typeof c === 'string'));
}

/** Takes a category out of the plan (or puts it back). Returns the updated list. */
export async function setPlanExclusion(householdId: string, categoryName: string, excluded: boolean) {
  const current = await planExclusions(householdId);
  if (excluded) current.add(categoryName);
  else current.delete(categoryName);
  const list = [...current].sort();
  await prisma.household.update({ where: { id: householdId }, data: { planExcludedCategories: list } });
  return { excludedCategories: list };
}

/** Due day of a card invoice (`month` = the month it closes in). */
function invoiceDueDay(month: string, closingDay: number | null, dueDay: number): Day {
  const dueMonth = closingDay && dueDay <= closingDay ? addMonths(month, 1) : month;
  const day = Math.min(dueDay, daysInMonth(dueMonth));
  return `${dueMonth}-${String(day).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------------------------
// Cash projection
// ---------------------------------------------------------------------------------------------

async function buildCashEvents(
  householdId: string,
  today: Day,
  end: Day,
  accounts: Awaited<ReturnType<typeof householdAccounts>>,
  skipRules: Set<string> = new Set()
) {
  const liquidIds = accounts.filter((a) => LIQUID_TYPES.has(a.type) && !a.excludeFromTotal).map((a) => a.id);
  const cardAccounts = accounts.filter((a) => a.type === 'CREDIT');
  const accountType = new Map(accounts.map((a) => [a.id, a.type]));

  const [unpaid, projections] = await Promise.all([
    prisma.transaction.findMany({
      where: {
        householdId,
        paid: false,
        type: { in: ['INCOME', 'EXPENSE'] },
        accountId: { in: liquidIds },
        date: { lte: utcDate(end), gte: utcDate(addDays(today, -365)) },
      },
      select: { id: true, date: true, amount: true, type: true, description: true, categoryName: true, accountId: true, recurringTransactionId: true, attachmentUrl: true },
      orderBy: { date: 'asc' },
    }),
    getRecurringProjections({ householdId, from: localDate(today), to: localDate(end) }),
  ]);

  const events: CashEvent[] = [];
  const overdueIncome: CashEvent[] = [];
  for (const t of unpaid) {
    if (isInvoicePayment(t.attachmentUrl)) continue;
    const due = dbDay(t.date);
    const isIncome = t.type === 'INCOME';
    const ev: CashEvent = {
      date: due,
      dueDate: due,
      amount: (isIncome ? 1 : -1) * t.amount.toNumber(),
      kind: isIncome ? 'income' : 'bill',
      label: t.description || '',
      overdue: due < today,
      transactionId: t.id,
      recurringTransactionId: t.recurringTransactionId ?? undefined,
      accountId: t.accountId ?? undefined,
      categoryName: t.categoryName,
    };
    // Late income is not counted on: it may never come. It is listed apart.
    if (isIncome && ev.overdue) overdueIncome.push(ev);
    else events.push(ev);
  }

  for (const p of projections) {
    if (accountType.get(p.accountId) === 'CREDIT') continue; // lands on a future invoice
    if (!liquidIds.includes(p.accountId)) continue;
    if (skipRules.has(p.recurringTransactionId)) continue;
    const isIncome = p.type === 'INCOME';
    events.push({
      date: p.date,
      dueDate: p.date,
      amount: (isIncome ? 1 : -1) * p.amount,
      kind: isIncome ? 'recurring_income' : 'recurring_bill',
      label: p.description || '',
      overdue: false,
      recurringTransactionId: p.recurringTransactionId,
      accountId: p.accountId,
      categoryName: p.categoryName,
    });
  }

  // Card invoices due up to the horizon (and unpaid ones that are already late).
  const thisMonth = monthOf(today);
  const invoiceMonths = [addMonths(thisMonth, -1), thisMonth, addMonths(thisMonth, 1)];
  for (const card of cardAccounts) {
    if (!card.dueDay) continue;
    // An unpaid invoice carries into the next one (previousBalance), so only the latest invoice
    // due up to the horizon is counted; the part it carries from a late invoice is due today.
    let latest: { due: Day; total: number; previous: number } | null = null;
    let firstLateDue: Day | null = null;
    for (const month of invoiceMonths) {
      const due = invoiceDueDay(month, card.closingDay, card.dueDay);
      if (due > end || due < addDays(today, -45)) continue;
      const invoice = await calculateCreditCardInvoice(card.id, month, householdId, { limit: 1 });
      if (invoice.data.isPaid || invoice.data.total < 0.01) continue;
      if (due < today && !firstLateDue) firstLateDue = due;
      latest = { due, total: invoice.data.total, previous: invoice.data.previousBalance };
    }
    if (!latest) continue;
    const late = latest.due < today ? latest.total : firstLateDue ? Math.min(latest.previous, latest.total) : 0;
    const onTime = round2(latest.total - late);
    const base = { kind: 'card_invoice' as const, label: card.name, accountId: card.id, categoryName: null };
    if (late > 0.005) events.push({ ...base, date: today, dueDate: firstLateDue ?? latest.due, amount: -round2(late), overdue: true });
    if (onTime > 0.005) events.push({ ...base, date: latest.due, dueDate: latest.due, amount: -onTime, overdue: false });
  }

  return { events, overdueIncome, liquidIds };
}

// ---------------------------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------------------------

export async function getFinancialHealth(householdId: string, now: Day = todayString()) {
  const today = now;
  const end = horizonEnd(today);
  const accounts = await householdAccounts(householdId);
  const liquid = accounts.filter((a) => LIQUID_TYPES.has(a.type) && !a.excludeFromTotal);
  const startBalance = liquid.reduce((s, a) => s + a.availableBalance.toNumber(), 0);


  // History: 3 full months before this one plus the current month.
  const month = monthOf(today);
  const historyStart = `${addMonths(month, -3)}-01`;
  const [txs, rules, lastByAccount, recentByAccount] = await Promise.all([
    prisma.transaction.findMany({
      where: { householdId, type: { in: ['INCOME', 'EXPENSE'] }, date: { gte: utcDate(historyStart), lte: utcDate(lastDayOfMonth(today)) } },
      select: { id: true, date: true, amount: true, type: true, description: true, categoryName: true, accountId: true, paid: true, recurringTransactionId: true, attachmentUrl: true },
    }),
    prisma.recurringTransaction.findMany({
      where: { householdId, isActive: true },
      select: { id: true, description: true, amount: true, categoryName: true, frequency: true, accountId: true, startDate: true },
    }),
    prisma.transaction.groupBy({
      by: ['accountId'],
      where: { householdId, date: { lte: utcDate(today) }, accountId: { not: null } },
      _max: { date: true },
    }),
    prisma.transaction.groupBy({
      by: ['accountId'],
      where: { householdId, date: { gte: utcDate(addDays(today, -60)), lte: utcDate(today) }, accountId: { not: null } },
      _count: { _all: true },
    }),
  ]);
  const reportable = txs.filter((t) => !isInvoicePayment(t.attachmentUrl));
  const historyMonths = [addMonths(month, -3), addMonths(month, -2), addMonths(month, -1)];
  const [categories, excludedFromPlan] = await Promise.all([customCategories(householdId), planExclusions(householdId)]);
  const customIsIncome = new Set(categories.filter((c) => c.type === 'INCOME').map((c) => c.categoryName));
  const isIncomeCategory = (name: string) => INCOME_CATEGORIES.has(name) || customIsIncome.has(name);

  // Recurrences that do not match reality.
  const recurringIssues = rules
    .map((r) => {
      const generated = reportable.filter((t) => t.recurringTransactionId === r.id);
      const lateUnpaid = generated.filter((t) => !t.paid && dbDay(t.date) < today);
      const ruleAmount = r.amount.toNumber();
      // What really happened: entries the rule generated, or paid ones that look like it (same
      // category and a close amount; for "other" categories also the same description), e.g. a
      // salary imported from the bank statement instead of confirmed from the rule.
      const generic = r.categoryName === 'OTHER_EXPENSES' || r.categoryName === 'OTHER_INCOME';
      const ruleKey = descriptionKey(r.description);
      const paidAmounts = reportable
        .filter((t) => t.paid && dbDay(t.date) >= addDays(today, -90) && dbDay(t.date) <= today)
        .filter(
          (t) =>
            t.recurringTransactionId === r.id ||
            (t.categoryName === r.categoryName &&
              Math.abs(t.amount.toNumber() - ruleAmount) <= ruleAmount * 0.35 &&
              (!generic || (ruleKey !== '' && descriptionKey(t.description) === ruleKey)))
        )
        .map((t) => t.amount.toNumber());
      const realAmount = paidAmounts.length >= 2 ? median(paidAmounts) : null;
      const drift = realAmount !== null && Math.abs(realAmount - ruleAmount) / ruleAmount > 0.1;
      // Running for 2+ months and nothing it generated was ever confirmed (or it was all deleted).
      const neverConfirmed = dbDay(r.startDate) < addDays(today, -60) && paidAmounts.length === 0;
      if (lateUnpaid.length < 2 && !drift && !neverConfirmed) return null;
      return {
        recurringTransactionId: r.id,
        description: r.description,
        categoryName: r.categoryName,
        ruleAmount,
        realAmount: drift ? round2(realAmount!) : null,
        lateUnpaidCount: lateUnpaid.length,
        neverConfirmed,
        excludedFromProjection: neverConfirmed && isIncomeCategory(r.categoryName),
        lateUnpaidIds: lateUnpaid.map((t) => t.id),
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
  // Recurring income that never showed up is not counted on (it is listed in recurringIssues).
  const unconfirmedIncomeRules = new Set(
    recurringIssues.filter((r) => r.neverConfirmed && isIncomeCategory(r.categoryName)).map((r) => r.recurringTransactionId)
  );
  const { events, overdueIncome } = await buildCashEvents(householdId, today, end, accounts, unconfirmedIncomeRules);
  const projection = projectCash(startBalance, events, today, end);


  // --- Data quality ---------------------------------------------------------------------------
  const lastDate = new Map(lastByAccount.map((r) => [r.accountId!, r._max.date ? dbDay(r._max.date) : null]));
  const recentCount = new Map(recentByAccount.map((r) => [r.accountId!, r._count._all]));
  const staleAccounts = accounts
    // Only accounts in regular use (5+ entries in 60 days): an idle account is not missing data.
    .filter((a) => (LIQUID_TYPES.has(a.type) || a.type === 'CREDIT') && !a.excludeFromTotal && (recentCount.get(a.id) ?? 0) >= 5)
    .map((a) => {
      const last = lastDate.get(a.id) ?? null;
      return { accountId: a.id, name: a.name, type: a.type, lastTransactionDate: last, daysSince: last ? daysBetween(last, today) : null };
    })
    .filter((a) => a.lastTransactionDate !== null && a.daysSince! >= 7)
    .sort((a, b) => b.daysSince! - a.daysSince!);
  const lastActivity = [...lastDate.values()].filter(Boolean).sort().at(-1) ?? null;
  const daysSinceLastActivity = lastActivity ? daysBetween(lastActivity, today) : null;
  const dataQuality = {
    lastActivity,
    daysSinceLastActivity,
    staleAccounts,
    // Insights about this month only make sense when recent spending is registered.
    reliable: daysSinceLastActivity !== null && daysSinceLastActivity <= 4 && staleAccounts.every((a) => a.daysSince! <= 14),
  };

  // --- Category pace ----------------------------------------------------------------------------
  const expenses = reportable.filter((t) => t.type === 'EXPENSE');
  const byCatMonth = new Map<string, Map<string, number>>();
  const countThisMonth = new Map<string, number>();
  for (const t of expenses) {
    const cat = t.categoryName || 'OTHER_EXPENSES';
    const m = monthOf(dbDay(t.date));
    if (m === monthOf(today) && dbDay(t.date) <= today) countThisMonth.set(cat, (countThisMonth.get(cat) ?? 0) + 1);
    const inner = byCatMonth.get(cat) ?? new Map<string, number>();
    inner.set(m, (inner.get(m) ?? 0) + t.amount.toNumber());
    byCatMonth.set(cat, inner);
  }
  const recurringCats = new Set(rules.map((r) => r.categoryName));
  const perMonth: Record<string, number> = { DAILY: 30, WEEKLY: 4.33, BIWEEKLY: 2, MONTHLY: 1, YEARLY: 1 / 12 };
  const recurringMonthlyByCat = new Map<string, number>();
  for (const r of rules) {
    recurringMonthlyByCat.set(r.categoryName, (recurringMonthlyByCat.get(r.categoryName) ?? 0) + r.amount.toNumber() * (perMonth[r.frequency] ?? 1));
  }
  const dayOfMonth = Number(today.slice(8, 10));
  const monthDays = daysInMonth(month);
  const budgets = await prisma.budget.findMany({
    where: { householdId, month: { gte: utcDate(`${month}-01`), lte: utcDate(lastDayOfMonth(today)) }, type: 'EXPENSE' },
  });
  const budgetByCat = new Map(budgets.map((b) => [b.categoryName, b.monthlyLimit.toNumber()]));

  const categoryPace = [...byCatMonth.entries()]
    .map(([categoryName, perMonth]) => {
      const history = historyMonths.map((m) => perMonth.get(m) ?? 0);
      const average = mean(history);
      const spent = perMonth.get(month) ?? 0;
      const kind = spendingKind(categoryName, recurringCats.has(categoryName), history, recurringMonthlyByCat.get(categoryName) ?? 0);
      const projected = projectCategory(spent, kind, average, dayOfMonth, monthDays, countThisMonth.get(categoryName) ?? 0);
      const budget = budgetByCat.get(categoryName) ?? null;
      return {
        categoryName,
        kind,
        spent: round2(spent),
        average: round2(average),
        projected: round2(projected),
        budget,
        vsAveragePct: average > 0 ? Math.round(((projected - average) / average) * 100) : null,
      };
    })
    // Categories out of the plan (spent on behalf of someone else) raise no pace or budget alert.
    .filter((c) => (c.spent > 0 || c.average > 0) && !excludedFromPlan.has(c.categoryName))
    .sort((a, b) => b.projected - a.projected);

  // --- Insights ---------------------------------------------------------------------------------
  type Insight = { id: string; severity: 'info' | 'warning' | 'critical'; kind: string; data: Record<string, unknown> };
  const insights: Insight[] = [];

  if (projection.firstNegativeDay) {
    insights.push({ id: 'negative_balance', severity: 'critical', kind: 'negative_balance', data: { date: projection.firstNegativeDay, lowest: projection.lowest } });
  }

  const overBudget = (c: (typeof categoryPace)[number]) => !!c.budget && c.projected > c.budget * 1.05 && c.projected - c.budget > 50;
  if (dataQuality.reliable && dayOfMonth >= 5) {
    for (const c of categoryPace) {
      // Over budget too: the budget insight below says it, once.
      if (c.kind === 'fixed' || c.average <= 0 || overBudget(c)) continue;
      const over = c.projected - c.average;
      if (over > 200 && c.projected > c.average * 1.2) {
        insights.push({ id: `pace_${c.categoryName}`, severity: 'warning', kind: 'category_pace', data: { ...c } });
      }
    }
  }
  for (const c of categoryPace) {
    if (overBudget(c)) {
      insights.push({ id: `budget_${c.categoryName}`, severity: c.spent > (c.budget ?? 0) ? 'critical' : 'warning', kind: 'budget_projection', data: { ...c } });
    }
  }

  // Big unusual purchases in the last 30 days.
  const last30 = addDays(today, -30);
  const amountsByCat = new Map<string, number[]>();
  for (const t of expenses) {
    const list = amountsByCat.get(t.categoryName || '') ?? [];
    list.push(t.amount.toNumber());
    amountsByCat.set(t.categoryName || '', list);
  }
  const unusual = expenses
    .filter((t) => dbDay(t.date) >= last30 && dbDay(t.date) <= today && !t.recurringTransactionId)
    .filter((t) => !excludedFromPlan.has(t.categoryName || 'OTHER_EXPENSES'))
    .filter((t) => {
      const amount = t.amount.toNumber();
      if (amount < 500) return false;
      const others = amountsByCat.get(t.categoryName || '') ?? [];
      return others.length < 4 ? amount >= 1000 : amount >= 3 * median(others);
    })
    .sort((a, b) => b.amount.toNumber() - a.amount.toNumber())
    .slice(0, 5)
    .map((t) => ({ id: t.id, date: dbDay(t.date), description: t.description, amount: t.amount.toNumber(), categoryName: t.categoryName }));
  if (unusual.length > 0) {
    insights.push({ id: 'unusual', severity: 'info', kind: 'unusual_purchases', data: { items: unusual, total: round2(unusual.reduce((s, t) => s + t.amount, 0)) } });
  }

  // Many small purchases.
  const small = expenses.filter((t) => dbDay(t.date) >= last30 && dbDay(t.date) <= today && t.amount.toNumber() < 50);
  if (small.length >= 20) {
    insights.push({ id: 'small', severity: 'info', kind: 'small_purchases', data: { count: small.length, total: round2(small.reduce((s, t) => s + t.amount.toNumber(), 0)) } });
  }

  // Betting.
  const betting = expenses.filter((t) => looksLikeBetting(t.description));
  if (betting.length > 0) {
    insights.push({ id: 'betting', severity: 'warning', kind: 'betting', data: { count: betting.length, total: round2(betting.reduce((s, t) => s + t.amount.toNumber(), 0)), since: historyStart } });
  }

  // Overdue bills (not cards: those come as invoices).
  const overdueBills = projection.timeline[0]?.events.filter((e) => e.overdue && e.kind === 'bill') ?? [];
  const overdueInvoices = projection.timeline[0]?.events.filter((e) => e.overdue && e.kind === 'card_invoice') ?? [];
  if (overdueBills.length + overdueInvoices.length > 0) {
    insights.push({
      id: 'overdue',
      severity: 'critical',
      kind: 'overdue_bills',
      data: { count: overdueBills.length + overdueInvoices.length, total: round2(-[...overdueBills, ...overdueInvoices].reduce((s, e) => s + e.amount, 0)) },
    });
  }

  if (recurringIssues.length > 0) {
    insights.push({ id: 'recurring', severity: 'warning', kind: 'recurring_mismatch', data: { count: recurringIssues.length } });
  }

  // Months: income vs expense (3 full months + current).
  const monthsSummary = [...historyMonths, month].map((m) => {
    const inMonth = reportable.filter((t) => monthOf(dbDay(t.date)) === m);
    const income = inMonth.filter((t) => t.type === 'INCOME').reduce((s, t) => s + t.amount.toNumber(), 0);
    const expense = inMonth.filter((t) => t.type === 'EXPENSE').reduce((s, t) => s + t.amount.toNumber(), 0);
    return { month: m, income: round2(income), expense: round2(expense), result: round2(income - expense), partial: m === month };
  });
  const full = monthsSummary.filter((m) => !m.partial);
  const avgIncome = mean(full.map((m) => m.income));
  const avgExpense = mean(full.map((m) => m.expense));
  const savingsRate = avgIncome > 0 ? Math.round(((avgIncome - avgExpense) / avgIncome) * 100) : null;
  if (savingsRate !== null && savingsRate < 0) {
    insights.push({ id: 'spending_more', severity: 'critical', kind: 'spending_more_than_income', data: { avgIncome: round2(avgIncome), avgExpense: round2(avgExpense), savingsRate } });
  }

  // Uncategorised spending ("Outras Despesas") that history can categorise.
  const recategorizable = await getRecategorizeSuggestions(householdId, 90, today);
  if (recategorizable.length > 0) {
    insights.push({ id: 'recategorize', severity: 'info', kind: 'recategorize', data: { count: recategorizable.length } });
  }

  const order = { critical: 0, warning: 1, info: 2 } as const;
  insights.sort((a, b) => order[a.severity] - order[b.severity]);

  const accountName = new Map(accounts.map((a) => [a.id, a.name]));
  return {
    today,
    horizonEnd: end,
    accounts: liquid.map((a) => ({ id: a.id, name: a.name, type: a.type, balance: a.availableBalance.toNumber() })),
    projection: {
      ...projection,
      timeline: projection.timeline.map((d) => ({
        ...d,
        events: d.events.map((e) => ({ ...e, accountName: e.accountId ? accountName.get(e.accountId) ?? null : null })),
      })),
    },
    overdueIncome: overdueIncome.map((e) => ({ ...e, amount: round2(e.amount) })),
    dataQuality,
    months: monthsSummary,
    averages: { income: round2(avgIncome), expense: round2(avgExpense), savingsRate },
    categoryPace,
    insights,
    recurringIssues,
    customCategories: categories,
  };
}

// ---------------------------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------------------------

export async function getMonthPlan(householdId: string, month: string, now: Day = todayString()) {
  const historyMonths = [addMonths(month, -3), addMonths(month, -2), addMonths(month, -1)].filter((m) => m < monthOf(now));
  // Planning the current month: the 3 months before it. Planning a future one: the last 3 full months.
  const months = historyMonths.length === 3 ? historyMonths : [addMonths(monthOf(now), -3), addMonths(monthOf(now), -2), addMonths(monthOf(now), -1)];
  const start = `${months[0]}-01`;
  const endDay = lastDayOfMonth(`${months[2]}-01`);

  const [txs, rules, budgets, health] = await Promise.all([
    prisma.transaction.findMany({
      where: { householdId, type: { in: ['INCOME', 'EXPENSE'] }, date: { gte: utcDate(start), lte: utcDate(endDay) } },
      select: { date: true, amount: true, type: true, categoryName: true, attachmentUrl: true },
    }),
    prisma.recurringTransaction.findMany({ where: { householdId, isActive: true } }),
    prisma.budget.findMany({ where: { householdId, month: { gte: utcDate(`${month}-01`), lte: utcDate(lastDayOfMonth(`${month}-01`)) } } }),
    getFinancialHealth(householdId, now),
  ]);
  const [categories, excluded] = await Promise.all([customCategories(householdId), planExclusions(householdId)]);
  const reportable = txs.filter((t) => !isInvoicePayment(t.attachmentUrl));

  const multiplier: Record<string, number> = { DAILY: 30, WEEKLY: 4.33, BIWEEKLY: 2, MONTHLY: 1, YEARLY: 1 / 12 };
  const customType = new Map(categories.map((c) => [c.categoryName, c.type]));
  const isIncomeCat = (name: string) => (isCustomCategoryName(name) ? customType.get(name) === 'INCOME' : INCOME_CATEGORIES.has(name));
  const recurringByCat = new Map<string, number>();
  let recurringIncome = 0;
  for (const r of rules) {
    const monthly = r.amount.toNumber() * (multiplier[r.frequency] ?? 1);
    if (isIncomeCat(r.categoryName)) recurringIncome += monthly;
    else recurringByCat.set(r.categoryName, (recurringByCat.get(r.categoryName) ?? 0) + monthly);
  }

  const totals = new Map<string, number[]>();
  const incomeByMonth = months.map(() => 0);
  for (const t of reportable) {
    const idx = months.indexOf(monthOf(dbDay(t.date)));
    if (idx < 0) continue;
    if (t.type === 'INCOME') {
      incomeByMonth[idx]! += t.amount.toNumber();
      continue;
    }
    const cat = t.categoryName || 'OTHER_EXPENSES';
    const arr = totals.get(cat) ?? months.map(() => 0);
    arr[idx]! += t.amount.toNumber();
    totals.set(cat, arr);
  }
  for (const cat of recurringByCat.keys()) if (!totals.has(cat)) totals.set(cat, months.map(() => 0));

  const averageIncome = mean(incomeByMonth);
  // Income to plan on: the median month (one exceptional month neither inflates nor sinks the
  // plan), or the recurring income if higher. The lowest month is reported as the floor.
  const conservativeIncome = Math.max(median(incomeByMonth), recurringIncome);
  // Categories out of the plan are listed apart, with their average, so they can be put back.
  const excludedCategories = [...totals.entries()]
    .filter(([categoryName]) => excluded.has(categoryName))
    .map(([categoryName, monthlyTotals]) => ({ categoryName, average: round2(mean(monthlyTotals)) }));
  for (const categoryName of excluded) {
    if (!totals.has(categoryName)) excludedCategories.push({ categoryName, average: 0 });
  }
  const history: CategoryHistory[] = [...totals.entries()].filter(([categoryName]) => !excluded.has(categoryName)).map(([categoryName, monthlyTotals]) => ({
    categoryName,
    monthlyTotals,
    hasRecurring: recurringByCat.has(categoryName),
    recurringMonthly: recurringByCat.get(categoryName) ?? 0,
  }));
  const suggestion = suggestBudgets(history, conservativeIncome);
  const currentBudget = new Map(budgets.filter((b) => b.type === 'EXPENSE').map((b) => [b.categoryName, b.monthlyLimit.toNumber()]));

  // Late bills: a plan to clear them.
  const overdue = health.projection.timeline[0]?.events.filter((e) => e.overdue && e.amount < 0) ?? [];
  const overdueTotal = round2(-overdue.reduce((s, e) => s + e.amount, 0));
  const surplus = Math.max(0, conservativeIncome - suggestion.total);
  const monthlyPayment = overdueTotal > 0 ? Math.min(overdueTotal, Math.max(surplus * 0.7, overdueTotal / 12)) : 0;

  return {
    month,
    historyMonths: months,
    income: {
      byMonth: incomeByMonth.map(round2),
      average: round2(averageIncome),
      recurring: round2(recurringIncome),
      planned: round2(conservativeIncome),
      lowest: round2(Math.min(...incomeByMonth)),
    },
    categories: suggestion.categories.map((c) => ({ ...c, currentBudget: currentBudget.get(c.categoryName) ?? null })),
    excludedCategories: excludedCategories.sort((a, b) => b.average - a.average),
    totals: {
      suggested: suggestion.total,
      currentBudgets: round2([...currentBudget.entries()].filter(([c]) => !excluded.has(c)).reduce((s, [, v]) => s + v, 0)),
      averageSpending: round2(suggestion.categories.reduce((s, c) => s + c.average, 0)),
      savings: round2(conservativeIncome - suggestion.total),
      gap: suggestion.gap,
    },
    debts: {
      overdue: overdue.map((e) => ({ label: e.label, amount: round2(-e.amount), dueDate: e.dueDate, kind: e.kind, transactionId: e.transactionId ?? null, accountName: e.accountName })),
      total: overdueTotal,
      monthlyPayment: round2(monthlyPayment),
      months: monthlyPayment > 0 ? Math.ceil(overdueTotal / monthlyPayment) : 0,
    },
    customCategories: categories,
  };
}

/** Upserts the month's expense budgets (only the ones given). A zero limit removes that budget. */
export async function applyPlan(householdId: string, month: string, items: Array<{ categoryName: string; monthlyLimit: number }>) {
  const monthDate = utcDate(`${month}-01`);
  const categories = await customCategories(householdId);
  const customType = new Map(categories.map((c) => [c.categoryName, c.type]));
  const expenseCats = new Set<string>(getCategoriesByType(CategoryType.EXPENSE));
  for (const it of items) {
    const ok = isCustomCategoryName(it.categoryName) ? customType.get(it.categoryName) === 'EXPENSE' : expenseCats.has(it.categoryName);
    if (!ok) throw new BadRequestError(`Not an expense category: ${it.categoryName}`);
  }
  await prisma.$transaction(
    items.map((it) =>
      it.monthlyLimit <= 0
        ? prisma.budget.deleteMany({ where: { householdId, categoryName: it.categoryName, month: monthDate, type: 'EXPENSE' } })
        : prisma.budget.upsert({
            where: { householdId_categoryName_month_type: { householdId, categoryName: it.categoryName, month: monthDate, type: 'EXPENSE' } },
            update: { monthlyLimit: it.monthlyLimit },
            create: { householdId, categoryName: it.categoryName, month: monthDate, type: 'EXPENSE', monthlyLimit: it.monthlyLimit },
          })
    )
  );
  return { saved: items.length };
}

// ---------------------------------------------------------------------------------------------
// Categorisation from history ("learns" from every correction: the latest category wins)
// ---------------------------------------------------------------------------------------------

async function categoryMemory(householdId: string) {
  const rows = await prisma.transaction.findMany({
    where: {
      householdId,
      type: { in: ['INCOME', 'EXPENSE'] },
      description: { not: null },
      categoryName: { notIn: ['OTHER_EXPENSES', 'OTHER_INCOME'] },
      date: { gte: utcDate(addDays(todayString(), -540)) },
    },
    select: { description: true, categoryName: true, type: true, updatedAt: true },
    orderBy: { updatedAt: 'desc' },
    take: 20000,
  });
  // Most recent first: for the full key, the latest correction of a merchant wins. A shorter
  // prefix is only trusted when every merchant sharing it has the same category.
  const memory = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const r of rows) {
    if (!r.categoryName) continue;
    descriptionKeys(r.description).forEach((key, i) => {
      const k = `${r.type}|${key}`;
      const known = memory.get(k);
      if (known === undefined) memory.set(k, r.categoryName!);
      else if (i > 0 && known !== r.categoryName) ambiguous.add(k);
    });
  }
  for (const k of ambiguous) memory.delete(k);
  return memory;
}

export function suggestCategory(memory: Map<string, string>, description: string | null | undefined, isIncome: boolean) {
  const type = isIncome ? 'INCOME' : 'EXPENSE';
  const fromHistory = descriptionKeys(description)
    .map((key) => memory.get(`${type}|${key}`))
    .find(Boolean);
  if (fromHistory) return { categoryName: fromHistory, source: 'history' as const };
  const fromKeyword = keywordCategory(description, isIncome);
  if (fromKeyword) return { categoryName: fromKeyword, source: 'keyword' as const };
  return { categoryName: isIncome ? 'OTHER_INCOME' : 'OTHER_EXPENSES', source: 'default' as const };
}

export async function getRecategorizeSuggestions(householdId: string, days = 90, now: Day = todayString()) {
  const [memory, rows] = await Promise.all([
    categoryMemory(householdId),
    prisma.transaction.findMany({
      where: { householdId, categoryName: { in: ['OTHER_EXPENSES', 'OTHER_INCOME'] }, date: { gte: utcDate(addDays(now, -days)) } },
      select: { id: true, date: true, amount: true, type: true, description: true, categoryName: true },
      orderBy: { date: 'desc' },
    }),
  ]);
  return rows
    .map((t) => {
      const s = suggestCategory(memory, t.description, t.type === 'INCOME');
      return s.source === 'default'
        ? null
        : { transactionId: t.id, date: dbDay(t.date), description: t.description, amount: t.amount.toNumber(), type: t.type, from: t.categoryName, suggested: s.categoryName, source: s.source };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
}

// ---------------------------------------------------------------------------------------------
// Statement import
// ---------------------------------------------------------------------------------------------

// Same namespace as recta-mcp, so a line imported there is recognised here (and vice versa).
const IMPORT_NAMESPACE = '6f1d1c3e-6f9b-5b4a-9a62-7265637461ff';
export function importClientId(externalId: string): string {
  const ns = Buffer.from(IMPORT_NAMESPACE.replace(/-/g, ''), 'hex');
  const h = createHash('sha1').update(Buffer.concat([ns, Buffer.from(externalId, 'utf8')])).digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

export interface ImportRow {
  externalId: string;
  date: Day;
  /** Signed: negative = money out. */
  amount: number;
  description?: string;
  /**
   * The id the client will send to `/transactions/batch` for this line. The apps build their own
   * UUIDv5 (namespace and key differ from the web's), so when given it is matched as is;
   * otherwise it is derived from `externalId` the way the web and recta-mcp do.
   */
  clientId?: string;
}

/**
 * Which statement lines are already in Recta (same clientId from an earlier import, or same
 * amount within `toleranceDays` on the account, transfers included) and a category for the rest.
 */
export async function previewImport(householdId: string, accountId: string, rows: ImportRow[], toleranceDays = 2) {
  const account = await prisma.account.findFirst({ where: { id: accountId, householdId }, select: { id: true, type: true } });
  if (!account) throw new BadRequestError('Account not found in this household');
  if (rows.length === 0) return { rows: [], summary: { total: 0, duplicates: 0, new: 0 } };

  const dates = rows.map((r) => r.date).sort();
  const clientIds = rows.map((r) => r.clientId ?? importClientId(r.externalId));
  const [existing, sameClient, memory] = await Promise.all([
    prisma.transaction.findMany({
      where: {
        householdId,
        date: { gte: utcDate(addDays(dates[0]!, -toleranceDays)), lte: utcDate(addDays(dates.at(-1)!, toleranceDays)) },
        OR: [{ accountId }, { fromAccountId: accountId }, { toAccountId: accountId }],
      },
      select: { id: true, date: true, amount: true, clientId: true, description: true },
    }),
    // A line imported before is the same transaction whatever its date was edited to.
    prisma.transaction.findMany({
      where: { householdId, clientId: { in: clientIds } },
      select: { id: true, date: true, amount: true, clientId: true, description: true },
    }),
    categoryMemory(householdId),
  ]);
  const byClient = new Map(sameClient.map((t) => [t.clientId!, t]));
  const used = new Set<string>();
  const isCard = account.type === 'CREDIT';

  const out = rows.map((r, i) => {
    const clientId = clientIds[i]!;
    let hit = byClient.get(clientId);
    if (!hit) {
      hit = existing.find(
        (t) =>
          !used.has(t.id) &&
          Math.abs(Math.abs(t.amount.toNumber()) - Math.abs(r.amount)) < 0.005 &&
          Math.abs(daysBetween(dbDay(t.date), r.date)) <= toleranceDays
      );
    }
    if (hit) used.add(hit.id);
    const isIncome = r.amount > 0;
    const suggestion = suggestCategory(memory, r.description, isIncome);
    return {
      ...r,
      clientId,
      status: hit ? ('duplicate' as const) : ('new' as const),
      matchedTransactionId: hit?.id ?? null,
      matchedDescription: hit?.description ?? null,
      type: isIncome ? 'INCOME' : 'EXPENSE',
      suggestedCategory: suggestion.categoryName,
      categorySource: suggestion.source,
      // Card statements: purchases are paid (they consume limit), like the rest of the app.
      paid: true,
      isCard,
    };
  });
  const duplicates = out.filter((r) => r.status === 'duplicate').length;
  return { rows: out, summary: { total: out.length, duplicates, new: out.length - duplicates } };
}

