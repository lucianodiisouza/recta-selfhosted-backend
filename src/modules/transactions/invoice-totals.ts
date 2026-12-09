import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import { CategoryType, TransactionType, getCategoriesByType } from '../../shared/enums/index.js';
import type { CalendarRange } from '../../shared/utils/calendar-range.js';

type Db = Prisma.TransactionClient | PrismaClient;

/**
 * Whether a card transaction lowers the debt (a refund/credit). The type decides; rows without a
 * usable type fall back to the category (legacy data), exactly as the invoice code always did.
 */
export function isCardCredit(type: string, categoryName: string): boolean {
  return (
    type === TransactionType.INCOME ||
    (type !== TransactionType.EXPENSE &&
      getCategoriesByType(CategoryType.INCOME).includes(categoryName as never))
  );
}

export interface CardAmountGroup {
  type: string;
  categoryName: string | null;
  amount: number;
}

/**
 * Net card spending (purchases - credits) from per (type, category) sums. Rows without a
 * category never counted, so their groups are skipped.
 */
export function netCardExpenses(groups: CardAmountGroup[]): number {
  return groups.reduce((sum, g) => {
    if (!g.categoryName) return sum;
    return isCardCredit(g.type, g.categoryName) ? sum - g.amount : sum + g.amount;
  }, 0);
}

export interface InvoiceBreakdownParams {
  accountId: string;
  householdId: string;
  /** The card's current balance (debt, positive). */
  cardBalance: number;
  /** Purchase period of the invoice, half-open (see invoicePeriod). */
  period: CalendarRange;
  /** `invoice_pay:<cardId>:<year>-<zeroBasedMonth>` of this invoice. */
  technicalIdentifier: string;
  /**
   * First day of the invoice still open today (see openInvoiceStart). Only invoices that already
   * closed carry their unpaid debt forward: a future invoice does not add up the open one and the
   * ones between them as if they were never going to be paid. Omitted = carry everything before
   * the period.
   */
  openInvoiceStart?: Date;
  /**
   * Due date of this invoice and today's calendar day (UTC midnight). With both, the opening debt
   * (card balance no transaction explains) only lands on invoices not yet due: with no history
   * there is nothing saying an earlier invoice went unpaid, and a card set up with "what I owe
   * now" showed that amount as late since the previous due date. Omitted = every invoice.
   */
  dueDate?: Date | null;
  today?: Date;
}

/**
 * Previous balance, net spending and payments of one card invoice.
 *
 * Shared by the invoice view and the payment flow. Sums run in the database (grouped by type and
 * category, so the income/expense rule above still applies per group) instead of loading the
 * card's whole history into memory.
 */
export async function computeInvoiceBreakdown(db: Db, p: InvoiceBreakdownParams) {
  const paymentPrefix = `invoice_pay:${p.accountId}:`;
  // Purchases carried into this invoice: before its period and, for a future invoice, before
  // the invoice that is still open.
  const carryBefore =
    p.openInvoiceStart && p.openInvoiceStart < p.period.gte ? p.openInvoiceStart : p.period.gte;

  // Sequential on purpose: inside an interactive transaction queries share one connection.
  // Card purchases/credits carried from closed invoices (payments excluded: they carry a marker)
  const previousGroups = await db.transaction.groupBy({
    by: ['type', 'categoryName'],
    where: { accountId: p.accountId, householdId: p.householdId, date: { lt: carryBefore }, attachmentUrl: { equals: null } },
    _sum: { amount: true },
    _count: { _all: true },
  });
  // Payments of earlier invoices. The tag says which invoice a payment settles; its date is the
  // day it was paid, usually after that invoice closed (fdbk #166: a September invoice paid in
  // October counted for neither month). Untagged legacy rows fall back to the date.
  const thisInvoice = invoiceKey(p.technicalIdentifier);
  const cardPayments = await db.transaction.findMany({
    where: { householdId: p.householdId, attachmentUrl: { startsWith: paymentPrefix } },
    select: { attachmentUrl: true, amount: true, date: true },
  });
  const previousPaymentsTotal = cardPayments.reduce((sum, t) => {
    const key = invoiceKey(t.attachmentUrl);
    const earlier = key !== null && thisInvoice !== null ? key < thisInvoice : t.date < p.period.gte;
    return earlier ? sum + t.amount.toNumber() : sum;
  }, 0);
  // Card purchases/credits in the period
  const currentGroups = await db.transaction.groupBy({
    by: ['type', 'categoryName'],
    where: {
      accountId: p.accountId,
      householdId: p.householdId,
      date: p.period,
      attachmentUrl: { equals: null },
    },
    _sum: { amount: true },
  });
  // Payments of this invoice, whatever day they were made (returned to clients as rows)
  const currentPayments = await db.transaction.findMany({
    where: { householdId: p.householdId, attachmentUrl: p.technicalIdentifier },
  });

  const toGroups = (rows: Array<{ type: string; categoryName: string | null; _sum: { amount: Prisma.Decimal | null } }>) =>
    rows.map((g) => ({ type: g.type, categoryName: g.categoryName, amount: g._sum.amount?.toNumber() ?? 0 }));

  const previousCount = previousGroups.reduce((n, g) => n + g._count._all, 0);
  let previousBalance = 0;

  if (previousCount > 0) {
    // All net spending before the period minus the payments of earlier invoices
    previousBalance = Math.max(0, netCardExpenses(toGroups(previousGroups)) - previousPaymentsTotal);
  } else {
    // No history before the period: the opening debt is the part of the current balance that no
    // transaction explains. Every card transaction counts, not only the ones in this period: a
    // purchase in installments books all its future installments on the balance at once, and
    // reading those as opening debt showed the whole purchase as previous balance on invoices
    // that have no installment yet.
    const allGroups = await db.transaction.groupBy({
      by: ['type', 'categoryName'],
      where: { accountId: p.accountId, householdId: p.householdId, attachmentUrl: { equals: null } },
      _sum: { amount: true },
    });
    const allPaymentsTotal = cardPayments.reduce((sum, t) => sum + t.amount.toNumber(), 0);
    const openingDebt = p.cardBalance - netCardExpenses(toGroups(allGroups)) + allPaymentsTotal;
    const alreadyDue = p.dueDate && p.today ? p.dueDate < p.today : false;
    previousBalance = alreadyDue ? 0 : Math.max(0, openingDebt - previousPaymentsTotal);
  }

  const currentNetExpenses = netCardExpenses(toGroups(currentGroups));
  const currentPaymentsTotal = currentPayments.reduce((sum, t) => sum + t.amount.toNumber(), 0);

  return { previousBalance, currentNetExpenses, currentPayments, currentPaymentsTotal };
}

/** Months since year 0 of the invoice an `invoice_pay:<cardId>:<year>-<zeroBasedMonth>` tag settles. */
function invoiceKey(tag: string | null): number | null {
  const match = tag?.match(/:(\d{4})-(\d{1,2})$/);
  if (!match) return null;
  return Number(match[1]) * 12 + Number(match[2]);
}
