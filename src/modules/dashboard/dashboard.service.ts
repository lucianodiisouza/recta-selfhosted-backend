import { prisma } from '../../shared/db/prisma.js';
import { monthRange, previousMonth } from '../../shared/utils/calendar-range.js';
import { TransactionType, CategoryType, GENERAL_BUDGET_CATEGORY, getCategoriesByType } from '../../shared/enums/index.js';
import {
  bucketMonthlyTotals,
  monthWindowDateRange,
  type MonthlyTotals,
  type MonthlyTypeSumRow,
} from './monthly-aggregates.js';
import type {
  DashboardOverviewQuery,
  DashboardOverviewResponse,
  DashboardSummary,
  DashboardTrend,
  DashboardForecast,
  ForecastMonthItem,
  CategoryBreakdown,
  MonthlyComparisonItem,
  BalanceEvolutionItem,
  FixedVsVariable,
  BudgetVsRealized,
  DashboardHeatmapDay,
} from './dashboard.schema.js';
import { isInvoicePayment, notInvoicePaymentSql } from '../transactions/invoice-payment.js';

/**
 * Columns the month summaries actually read (summary, category breakdown, fixed vs
 * variable, budget vs realized): not the full row with notes, attachments, etc.
 */
const summaryTransactionSelect = {
  type: true,
  amount: true,
  accountId: true,
  categoryName: true,
  recurringTransactionId: true,
  attachmentUrl: true,
} as const;

/**
 * Whether a row counts as income or expense in the dashboard. Card purchases count on their own
 * date and category, like any expense; the invoice payment only moves money to the card and would
 * count them twice (fdbk #170). Transfers and allocations never count.
 */
function isReportable(t: { type: string; attachmentUrl: string | null }): boolean {
  if (t.type === TransactionType.TRANSFER || t.type === TransactionType.ALLOCATION) return false;
  return !isInvoicePayment(t.attachmentUrl);
}

/**
 * Get complete dashboard overview with all aggregated data
 */
export async function getDashboardOverview(query: DashboardOverviewQuery): Promise<DashboardOverviewResponse> {
  const { householdId, month } = query;
  const monthDates = monthRange(month);
  // Previous month for trends
  const prevMonthDates = monthRange(previousMonth(month));

  // Fetch all data in parallel
  const [
    currentMonthTransactions,
    previousMonthTransactions,
    budgets,
    recurringTransactionsRaw,
    last12MonthsData,
    heatmap,
  ] = await Promise.all([
    // Current month transactions
    prisma.transaction.findMany({
      where: {
        householdId,
        date: monthDates,
      },
      select: summaryTransactionSelect,
    }),
    // Previous month transactions
    prisma.transaction.findMany({
      where: {
        householdId,
        date: prevMonthDates,
      },
      select: summaryTransactionSelect,
    }),
    // Budgets for current month
    prisma.budget.findMany({
      where: {
        householdId,
        month: monthDates,
      },
    }),
    // Recurring transactions (active)
    prisma.recurringTransaction.findMany({
      where: { householdId, isActive: true },
    }),
    // Last 12 months aggregated (balance evolution); the last 6 feed the monthly comparison
    getMonthlyAggregates(householdId, 12, month),
    // Heatmap (daily spending)
    getHeatmapData(householdId, month),
  ]);
  const last6MonthsData = last12MonthsData.slice(-6);

  // Infer transaction type from category for recurring transactions
  const incomeCategories = getCategoriesByType(CategoryType.INCOME);
  const recurringTransactions = recurringTransactionsRaw.map(rt => ({
    ...rt,
    type: incomeCategories.includes(rt.categoryName as any) 
      ? TransactionType.INCOME 
      : TransactionType.EXPENSE,
  }));

  // Calculate summary
  const summary = calculateSummary(currentMonthTransactions);
  const previousSummary = calculateSummary(previousMonthTransactions);

  // Calculate trend
  const trend = calculateTrend(summary, previousSummary);

  // Calculate forecast (based on last month + recurring)
  const forecast = calculateForecast(previousSummary, recurringTransactions, month, summary.balance);

  // Calculate category breakdown
  const categoryBreakdown = calculateCategoryBreakdown(currentMonthTransactions);

  // Monthly comparison (last 6 months)
  const monthlyComparison = formatMonthlyComparison(last6MonthsData);

  // Balance evolution (last 12 months)
  const balanceEvolution = formatBalanceEvolution(last12MonthsData);

  // Fixed vs Variable
  const fixedVsVariable = calculateFixedVsVariable(
    currentMonthTransactions,
    recurringTransactions
  );

  // Budget vs Realized
  const budgetVsRealized = calculateBudgetVsRealized(
    budgets,
    currentMonthTransactions,
    summary
  );

  return {
    summary,
    trend,
    forecast,
    categoryBreakdown,
    monthlyComparison,
    balanceEvolution,
    fixedVsVariable,
    budgetVsRealized,
    heatmap,
  };
}

/**
 * Calculate income/expense summary from transactions
 */
function calculateSummary(
  transactions: Array<{
    type: string;
    amount: { toNumber: () => number } | number;
    attachmentUrl: string | null;
  }>
): DashboardSummary {
  let totalIncome = 0;
  let totalExpense = 0;

  for (const t of transactions) {
    if (!isReportable(t)) continue;

    const amount = typeof t.amount === 'number' ? t.amount : t.amount.toNumber();

    if (t.type === TransactionType.INCOME) {
      totalIncome += amount;
    } else if (t.type === TransactionType.EXPENSE) {
      totalExpense += Math.abs(amount);
    }
  }

  return {
    totalIncome,
    totalExpense,
    balance: totalIncome - totalExpense,
  };
}

/**
 * Calculate trend comparing current and previous month
 */
function calculateTrend(current: DashboardSummary, previous: DashboardSummary): DashboardTrend {
  const incomeChange = previous.totalIncome > 0
    ? ((current.totalIncome - previous.totalIncome) / previous.totalIncome) * 100
    : (current.totalIncome > 0 ? 100 : 0);

  const expenseChange = previous.totalExpense > 0
    ? ((current.totalExpense - previous.totalExpense) / previous.totalExpense) * 100
    : (current.totalExpense > 0 ? 100 : 0);

  const previousBalance = previous.totalIncome - previous.totalExpense;
  const currentBalance = current.totalIncome - current.totalExpense;
  const balanceChange = previousBalance !== 0
    ? ((currentBalance - previousBalance) / Math.abs(previousBalance)) * 100
    : (currentBalance !== 0 ? (currentBalance > 0 ? 100 : -100) : 0);

  return {
    incomeChange,
    expenseChange,
    balanceChange,
    incomeTrend: incomeChange > 0 ? 'up' : incomeChange < 0 ? 'down' : 'stable',
    expenseTrend: expenseChange > 0 ? 'up' : expenseChange < 0 ? 'down' : 'stable',
  };
}

/**
 * Calculate forecast for next month, plus a 6-month-forward projection.
 */
function calculateForecast(
  previousSummary: DashboardSummary,
  recurringTransactions: Array<{
    type: string;
    amount: { toNumber: () => number } | number;
    frequency?: string;
  }>,
  currentMonth: string,
  currentBalance: number
): DashboardForecast {
  // Base prediction on previous month
  let predictedIncome = previousSummary.totalIncome;
  let predictedExpense = previousSummary.totalExpense;

  // Add recurring transactions (card ones too: their charges are expenses like any other)
  for (const rt of recurringTransactions) {
    const amount = typeof rt.amount === 'number' ? rt.amount : rt.amount.toNumber();
    // For periodic transactions (e.g. BIWEEKLY salary), the per-occurrence amount
    // needs to be multiplied by the number of occurrences that fall in a month
    // so that the monthly forecast reflects the real impact (e.g. quinzenal 8,000 -> 16,000).
    const monthlyMultiplier = getMonthlyMultiplier(rt.frequency);

    if (rt.type === TransactionType.INCOME) {
      predictedIncome += amount * monthlyMultiplier;
    } else if (rt.type === TransactionType.EXPENSE) {
      predictedExpense += Math.abs(amount) * monthlyMultiplier;
    }
  }

  const predictedBalance = predictedIncome - predictedExpense;

  // 6-month-forward projection: reuse the same monthly income/expense estimate
  // computed above (previous month's actuals + active recurring transactions)
  // and project it forward linearly for months +1 through +6. This is a simple,
  // explainable model — no seasonality or growth assumptions — that accumulates
  // the predicted balance starting from the current running balance.
  const next6Months = buildNext6MonthsForecast(
    currentMonth,
    predictedIncome,
    predictedExpense,
    currentBalance
  );

  return {
    predictedIncome,
    predictedExpense,
    predictedBalance,
    next6Months,
  };
}

/**
 * Project the monthly income/expense estimate forward for the next 6 months
 * (current month +1 through +6), accumulating the predicted balance starting
 * from the current running balance.
 */
function buildNext6MonthsForecast(
  currentMonth: string,
  monthlyIncome: number,
  monthlyExpense: number,
  currentBalance: number
): ForecastMonthItem[] {
  const [year, monthNum] = currentMonth.split('-').map(Number);
  const items: ForecastMonthItem[] = [];
  let runningBalance = currentBalance;

  for (let k = 1; k <= 6; k++) {
    let targetYear = year;
    let targetMonth = monthNum + k;

    while (targetMonth > 12) {
      targetMonth -= 12;
      targetYear += 1;
    }

    runningBalance += monthlyIncome - monthlyExpense;

    items.push({
      month: `${targetYear}-${String(targetMonth).padStart(2, '0')}`,
      predictedIncome: monthlyIncome,
      predictedExpense: monthlyExpense,
      predictedBalance: runningBalance,
    });
  }

  return items;
}

/**
 * Return how many occurrences of a recurring transaction fall in a typical month
 * based on its frequency. Used to scale periodic amounts for monthly forecasts.
 *
 * Note: BIWEEKLY is labeled "Quinzenal" in pt-BR and other locales where it is
 * commonly used as "twice per month" (e.g. salaries paid on the 15th and 30th),
 * so we treat it as exactly 2 occurrences per month for forecasting purposes.
 * For other frequencies we use a yearly average (52/12, 26/12) so the projection
 * is statistically representative over a 12-month window.
 */
function getMonthlyMultiplier(frequency?: string): number {
  switch (frequency) {
    case 'DAILY':
      // ~30 days per month
      return 30;
    case 'WEEKLY':
      // ~4.33 weeks per month
      return 52 / 12;
    case 'BIWEEKLY':
      // Treated as twice per month to match user expectation of "quinzenal".
      return 2;
    case 'MONTHLY':
      return 1;
    case 'YEARLY':
      return 1 / 12;
    default:
      return 1;
  }
}

/**
 * Calculate spending by category
 */
function calculateCategoryBreakdown(
  transactions: Array<{
    type: string;
    amount: { toNumber: () => number } | number;
    categoryName: string | null;
    attachmentUrl: string | null;
  }>
): CategoryBreakdown[] {
  const categoryMap = new Map<string, { income: number; expense: number }>();

  for (const t of transactions) {
    if (!t.categoryName || !isReportable(t)) continue;

    const amount = typeof t.amount === 'number' ? t.amount : t.amount.toNumber();

    if (!categoryMap.has(t.categoryName)) {
      categoryMap.set(t.categoryName, { income: 0, expense: 0 });
    }

    const cat = categoryMap.get(t.categoryName)!;
    if (t.type === TransactionType.INCOME) {
      cat.income += amount;
    } else if (t.type === TransactionType.EXPENSE) {
      cat.expense += Math.abs(amount);
    }
  }

  return Array.from(categoryMap.entries())
    .map(([name, data]) => ({
      name,
      income: data.income,
      expense: data.expense,
      total: data.income - data.expense,
    }))
    .filter(c => c.income !== 0 || c.expense !== 0)
    .sort((a, b) => b.expense - a.expense);
}

/**
 * Monthly income/expense for the last N months (current month included), oldest first.
 *
 * One grouped query over the whole window instead of a findMany per month. Same filters
 * as the per-month loads: income/expense only (transfers and allocations excluded), all
 * paid states, card purchases included and invoice payments excluded (fdbk #170).
 */
async function getMonthlyAggregates(
  householdId: string,
  months: number,
  currentMonth: string
): Promise<MonthlyTotals[]> {
  const { start, endExclusive } = monthWindowDateRange(currentMonth, months);

  // "date"::timestamp keeps the DATE a plain calendar date (no session time zone involved).
  const rows = await prisma.$queryRaw<MonthlyTypeSumRow[]>`
    SELECT
      to_char("date"::timestamp, 'YYYY-MM') AS month,
      type::text AS type,
      SUM(amount)::text AS "total",
      SUM(ABS(amount))::text AS "absTotal"
    FROM "transactions"
    WHERE "household_id" = ${householdId}::uuid
      AND "date" >= ${start}::date
      AND "date" < ${endExclusive}::date
      AND type IN ('INCOME', 'EXPENSE')
      AND ${notInvoicePaymentSql()}
    GROUP BY 1, 2
  `;

  return bucketMonthlyTotals(rows, currentMonth, months);
}

/**
 * Format monthly comparison data
 */
function formatMonthlyComparison(
  data: Array<{ month: string; income: number; expense: number }>
): MonthlyComparisonItem[] {
  return data.map(d => ({
    month: formatMonthLabel(d.month),
    income: d.income,
    expense: d.expense,
  }));
}

/**
 * Format balance evolution data
 */
function formatBalanceEvolution(
  data: Array<{ month: string; income: number; expense: number }>
): BalanceEvolutionItem[] {
  let runningBalance = 0;
  return data.map(d => {
    runningBalance += d.income - d.expense;
    return {
      month: formatMonthLabel(d.month),
      balance: runningBalance,
    };
  });
}

/**
 * Format month string to short label (e.g., "2024-01" -> "Jan")
 */
function formatMonthLabel(month: string): string {
  const [year, monthNum] = month.split('-').map(Number);
  const date = new Date(year, monthNum - 1, 1);
  return date.toLocaleString('pt-BR', { month: 'short' }).replace('.', '');
}

/**
 * Calculate fixed vs variable expenses
 */
function calculateFixedVsVariable(
  transactions: Array<{
    type: string;
    amount: { toNumber: () => number } | number;
    attachmentUrl: string | null;
    recurringTransactionId: string | null;
  }>,
  recurringTransactions: Array<{ id: string }>
): FixedVsVariable {
  const recurringIds = new Set(recurringTransactions.map(rt => rt.id));
  
  let fixed = 0;
  let variable = 0;

  for (const t of transactions) {
    if (t.type !== TransactionType.EXPENSE || !isReportable(t)) continue;

    const amount = Math.abs(typeof t.amount === 'number' ? t.amount : t.amount.toNumber());

    // If transaction is linked to a recurring transaction, it's fixed
    if (t.recurringTransactionId && recurringIds.has(t.recurringTransactionId)) {
      fixed += amount;
    } else {
      variable += amount;
    }
  }

  const total = fixed + variable;
  return {
    fixed,
    variable,
    fixedPercentage: total > 0 ? (fixed / total) * 100 : 0,
    variablePercentage: total > 0 ? (variable / total) * 100 : 0,
  };
}

/**
 * Calculate budget vs realized
 */
function calculateBudgetVsRealized(
  budgets: Array<{
    categoryName: string;
    type: string;
    monthlyLimit: { toNumber: () => number } | number;
  }>,
  transactions: Array<{
    type: string;
    amount: { toNumber: () => number } | number;
    categoryName: string | null;
    attachmentUrl: string | null;
  }>,
  summary: DashboardSummary
): BudgetVsRealized[] {
  // Calculate spending by category
  const categorySpending = new Map<string, number>();
  const categoryIncome = new Map<string, number>();

  for (const t of transactions) {
    if (!t.categoryName || !isReportable(t)) continue;

    const amount = Math.abs(typeof t.amount === 'number' ? t.amount : t.amount.toNumber());

    if (t.type === TransactionType.EXPENSE) {
      categorySpending.set(t.categoryName, (categorySpending.get(t.categoryName) || 0) + amount);
    } else if (t.type === TransactionType.INCOME) {
      categoryIncome.set(t.categoryName, (categoryIncome.get(t.categoryName) || 0) + amount);
    }
  }

  return budgets.map(budget => {
    const budgeted = typeof budget.monthlyLimit === 'number' ? budget.monthlyLimit : budget.monthlyLimit.toNumber();
    const isExpenseBudget = budget.type === CategoryType.EXPENSE || budget.type === 'EXPENSE';
    let spent: number;

    if (budget.categoryName === 'Geral' || budget.categoryName === GENERAL_BUDGET_CATEGORY) {
      // General budget - use total
      spent = isExpenseBudget ? summary.totalExpense : summary.totalIncome;
    } else {
      spent = isExpenseBudget
        ? (categorySpending.get(budget.categoryName) || 0)
        : (categoryIncome.get(budget.categoryName) || 0);
    }

    const percentage = budgeted > 0 ? (spent / budgeted) * 100 : 0;
    const remaining = budgeted - spent;
    const status: 'ok' | 'warning' | 'exceeded' = 
      percentage >= 100 ? 'exceeded' : percentage >= 80 ? 'warning' : 'ok';

    return {
      category: budget.categoryName,
      type: (isExpenseBudget ? 'EXPENSE' : 'INCOME') as 'INCOME' | 'EXPENSE',
      budgeted,
      spent,
      remaining,
      percentage: Math.min(percentage, 1000), // Cap at 1000%
      status,
    };
  }).sort((a, b) => {
    // Sort: exceeded first, then warning, then ok
    const statusOrder = { exceeded: 0, warning: 1, ok: 2 };
    if (statusOrder[a.status] !== statusOrder[b.status]) {
      return statusOrder[a.status] - statusOrder[b.status];
    }
    return b.percentage - a.percentage;
  });
}

/**
 * Get heatmap data for daily spending
 */
async function getHeatmapData(
  householdId: string,
  month: string
): Promise<{ month: string; data: DashboardHeatmapDay[]; total: number; daysInMonth: number }> {
  const [year, monthNum] = month.split('-').map(Number);
  const { gte: monthStart, lt: nextMonthStart } = monthRange(month);
  const daysInMonth = new Date(year, monthNum, 0).getDate();

  // Use raw SQL for efficient aggregation
  const dailySpending = await prisma.$queryRaw<Array<{ day: number; amount: string }>>`
    SELECT 
      EXTRACT(DAY FROM date)::integer as day,
      SUM(ABS(amount))::text as amount
    FROM "transactions"
    WHERE "household_id" = ${householdId}::uuid
      AND date >= ${monthStart}
      AND date < ${nextMonthStart}
      AND type = 'EXPENSE'
      AND ${notInvoicePaymentSql()}
    GROUP BY EXTRACT(DAY FROM date)
    ORDER BY day
  `;

  const spendingMap = new Map<number, number>();
  for (const row of dailySpending) {
    spendingMap.set(row.day, parseFloat(row.amount));
  }

  const data: DashboardHeatmapDay[] = [];
  let total = 0;

  for (let day = 1; day <= daysInMonth; day++) {
    const amount = spendingMap.get(day) || 0;
    data.push({ day, amount });
    total += amount;
  }

  return { month, data, total, daysInMonth };
}
