/**
 * Pure balance arithmetic shared by the balance service, the transaction service and the
 * repair scripts. No I/O: every function here maps numbers to numbers so the invariants can
 * be unit tested (see balance-math.test.ts).
 *
 * Sign conventions:
 * - Bank accounts (CHECKING, SAVINGS, CASH, INVESTMENT): balance is money held. Income adds,
 *   expense subtracts.
 * - Credit cards (CREDIT): balance is DEBT, a positive number. An expense (purchase) adds to
 *   the debt, an income (refund/credit) subtracts from it. Available limit = limit - debt.
 * - Per account: total_balance = available_balance + allocated_balance.
 */
import { BadRequestError } from '../errors/app-error.js';

const CREDIT = 'CREDIT';
const INCOME = 'INCOME';
const EXPENSE = 'EXPENSE';

// ============================================================================
// INCOME / EXPENSE
// ============================================================================

/**
 * Balance change a paid INCOME/EXPENSE transaction applies to its account.
 * @param amount Transaction amount (positive)
 * @param isIncome True for INCOME, false for EXPENSE
 * @param accountType Account type (CREDIT flips the sign: card balance is debt)
 * @returns Positive number to increment, negative number to decrement
 */
export function calculateBalanceChange(amount: number, isIncome: boolean, accountType: string): number {
  const isCreditCard = accountType === CREDIT;
  if (isCreditCard) {
    return isIncome ? -amount : amount;
  }
  return isIncome ? amount : -amount;
}

/** Only paid transactions move a balance; pending ones change nothing until paid. */
export function paidBalanceChange(amount: number, isIncome: boolean, paid: boolean, accountType: string): number {
  return paid ? calculateBalanceChange(amount, isIncome, accountType) : 0;
}

/** Side of a transaction that matters for its account balance. */
export interface TransactionBalanceSide {
  accountId: string | null;
  /** Null when the account no longer exists (deleted, FK set to NULL). */
  accountType: string | null;
  type: string;
  amount: number;
  paid: boolean;
}

export interface AccountBalanceChange {
  accountId: string;
  change: number;
}

/**
 * Balance changes to apply, in order, when a transaction goes from `before` to `after`.
 * Mirrors the historical case analysis of updateTransaction exactly:
 *
 * 1. Type changed: reverse the old effect (if it was paid), apply the new one (if paid).
 * 2. Only paid toggled: apply or reverse the effect.
 * 3. Account changed: reverse on the old account, apply on the new one.
 * 4. Amount changed: apply the difference (or reverse/apply when paid also toggled).
 *
 * Cases 3 and 4 keep the old income/expense direction (the type did not change there).
 */
export function planTransactionUpdateBalanceChanges(
  before: TransactionBalanceSide,
  after: TransactionBalanceSide
): AccountBalanceChange[] {
  const changes: AccountBalanceChange[] = [];
  const push = (accountId: string, change: number) => changes.push({ accountId, change });

  const oldIsIncome = before.type === INCOME;
  const newIsIncome = after.type === INCOME;
  const accountChanged = after.accountId !== before.accountId;
  const amountChanged = after.amount !== before.amount;
  const paidChanged = after.paid !== before.paid;
  const typeChanged = after.type !== before.type;

  const oldAccountId = before.accountId;
  const oldAccountType = before.accountType;
  const newAccountId = after.accountId;
  const newAccountType = after.accountType;

  if (typeChanged && oldAccountId && oldAccountType) {
    if (before.paid) {
      push(oldAccountId, -calculateBalanceChange(before.amount, oldIsIncome, oldAccountType));
    }
    if (after.paid) {
      const finalAccountId = accountChanged ? (newAccountId || oldAccountId) : oldAccountId;
      const finalAccountType = accountChanged ? (newAccountType || oldAccountType) : oldAccountType;
      const finalAmount = amountChanged ? after.amount : before.amount;
      if (finalAccountId && finalAccountType) {
        push(finalAccountId, calculateBalanceChange(finalAmount, newIsIncome, finalAccountType));
      }
    }
  } else if (paidChanged && !amountChanged && !accountChanged && !typeChanged && oldAccountId && oldAccountType) {
    if (before.paid && !after.paid) {
      push(oldAccountId, -calculateBalanceChange(before.amount, oldIsIncome, oldAccountType));
    } else if (!before.paid && after.paid) {
      push(oldAccountId, calculateBalanceChange(before.amount, oldIsIncome, oldAccountType));
    }
  } else if (accountChanged && !typeChanged) {
    if (before.paid && oldAccountId && oldAccountType) {
      push(oldAccountId, -calculateBalanceChange(before.amount, oldIsIncome, oldAccountType));
    }
    if (after.paid && newAccountId && newAccountType) {
      push(newAccountId, calculateBalanceChange(after.amount, oldIsIncome, newAccountType));
    }
  } else if (amountChanged && !accountChanged && !typeChanged && oldAccountId && oldAccountType) {
    if (before.paid && after.paid) {
      const difference =
        calculateBalanceChange(after.amount, oldIsIncome, oldAccountType) -
        calculateBalanceChange(before.amount, oldIsIncome, oldAccountType);
      if (difference !== 0) {
        push(oldAccountId, difference);
      }
    } else if (before.paid && !after.paid) {
      push(oldAccountId, -calculateBalanceChange(before.amount, oldIsIncome, oldAccountType));
    } else if (!before.paid && after.paid) {
      push(oldAccountId, calculateBalanceChange(after.amount, oldIsIncome, oldAccountType));
    }
  }

  return changes;
}

// ============================================================================
// ACCOUNT BALANCE FIELDS
// ============================================================================

export interface AccountBalances {
  totalBalance: number;
  availableBalance: number;
  allocatedBalance: number;
}

export interface BalanceFieldsUpdate {
  totalBalanceChange?: number;
  availableBalanceChange?: number;
  allocatedBalanceChange?: number;
}

export interface NextAccountBalances extends AccountBalances {
  /** Increment for the legacy `balance` column. */
  legacyBalanceChange: number;
}

/**
 * New balance fields for a normal INCOME/EXPENSE change: the change lands on available,
 * allocated is untouched, and total is re-derived as available + allocated.
 */
export function applyNormalTransactionChange(
  current: Pick<AccountBalances, 'availableBalance' | 'allocatedBalance'>,
  balanceChange: number
): NextAccountBalances {
  const availableBalance = current.availableBalance + balanceChange;
  const allocatedBalance = current.allocatedBalance;
  return {
    availableBalance,
    allocatedBalance,
    totalBalance: availableBalance + allocatedBalance,
    legacyBalanceChange: balanceChange,
  };
}

/**
 * New balance fields for a transfer/allocation leg. Throws (BadRequestError) when the result
 * would leave available or allocated negative.
 *
 * - totalBalanceChange set (transfers): total moves by it.
 * - totalBalanceChange unset (allocations/deallocations): total = available + allocated, and
 *   the legacy balance does not move (money only shifts between available and allocated).
 */
export function applyBalanceFieldsUpdate(
  accountId: string,
  current: AccountBalances,
  update: BalanceFieldsUpdate
): NextAccountBalances {
  const availableBalance = current.availableBalance + (update.availableBalanceChange || 0);
  const allocatedBalance = current.allocatedBalance + (update.allocatedBalanceChange || 0);
  const totalBalance =
    update.totalBalanceChange !== undefined
      ? current.totalBalance + update.totalBalanceChange
      : availableBalance + allocatedBalance;

  // Only the leg that loses money is checked. An account can already sit below zero (opening
  // balance in overdraft, fdbk #133); money coming into it must go through even when it is
  // still not enough to bring it back to zero.
  if (availableBalance < 0 && (update.availableBalanceChange || 0) < 0) {
    throw new BadRequestError(`Insufficient available balance in account ${accountId}`);
  }
  if (allocatedBalance < 0) {
    throw new BadRequestError(`Allocated balance cannot be negative for account ${accountId}`);
  }

  // The `=== 0` branch is kept for any caller that still freezes the total on purpose.
  const legacyBalanceChange =
    update.totalBalanceChange !== undefined
      ? update.totalBalanceChange === 0
        ? update.availableBalanceChange || 0
        : update.totalBalanceChange
      : 0;

  return { totalBalance, availableBalance, allocatedBalance, legacyBalanceChange };
}

/** Both legs of a transfer: each side's total moves with its available (ADR: per-account invariant). */
export function transferBalanceUpdates(amount: number): { from: BalanceFieldsUpdate; to: BalanceFieldsUpdate } {
  return {
    from: { totalBalanceChange: -amount, availableBalanceChange: -amount },
    to: { totalBalanceChange: amount, availableBalanceChange: amount },
  };
}

/** Allocation moves money from available to allocated inside the same bank account. */
export function allocationBalanceUpdate(amount: number): BalanceFieldsUpdate {
  return { availableBalanceChange: -amount, allocatedBalanceChange: amount };
}

/** Deallocation moves money from allocated back to available. */
export function deallocationBalanceUpdate(amount: number): BalanceFieldsUpdate {
  return { availableBalanceChange: amount, allocatedBalanceChange: -amount };
}

/** Invariant check: total = available + allocated (cent tolerance), available/allocated >= 0. */
export function balanceInvariantDrift(balances: AccountBalances): number {
  return balances.availableBalance + balances.allocatedBalance - balances.totalBalance;
}

// ============================================================================
// CREDIT CARD LIMIT
// ============================================================================

/** Card's effective limit: total_limit (credit limit + allocations), else credit_limit. */
export function effectiveCardLimit(totalLimit: number | null | undefined, creditLimit: number | null | undefined): number {
  return totalLimit || creditLimit || 0;
}

/** total_limit after allocating `amount` of guarantee to the card. */
export function totalLimitAfterAllocation(
  totalLimit: number | null | undefined,
  creditLimit: number | null | undefined,
  amount: number
): number {
  return effectiveCardLimit(totalLimit, creditLimit) + amount;
}

/** total_limit after releasing `amount` of guarantee (never below zero). */
export function totalLimitAfterDeallocation(totalLimit: number | null | undefined, amount: number): number {
  return Math.max(0, (totalLimit || 0) - amount);
}

/**
 * Card debt: the positive paid balance plus pending (unpaid) purchases, minus pending
 * credits. Never negative.
 */
export function creditCardDebt(balance: number, unpaid: Array<{ type: string; amount: number }>): number {
  const paidDebt = Math.max(0, balance);
  const unpaidDebt = unpaid.reduce((sum, t) => {
    if (t.type === EXPENSE) return sum + t.amount;
    if (t.type === INCOME) return sum - t.amount;
    return sum;
  }, 0);
  return Math.max(0, paidDebt + unpaidDebt);
}

/**
 * available_limit = limit - debt - limitAdjustment, clamped to [0, limit].
 *
 * `limitAdjustment` is the manual correction of the used limit (fdbk #108): it only moves the
 * available limit, never the debt, the invoice or any balance.
 */
export function creditCardAvailableLimit(input: {
  balance: number;
  totalLimit: number | null | undefined;
  creditLimit: number | null | undefined;
  unpaid: Array<{ type: string; amount: number }>;
  limitAdjustment?: number | null;
}): number {
  const limit = effectiveCardLimit(input.totalLimit, input.creditLimit);
  const adjustment = input.limitAdjustment ?? 0;
  const available = roundCents(limit - creditCardDebt(input.balance, input.unpaid) - adjustment);
  // A negative adjustment must not push the available limit above the limit itself.
  return Math.min(limit, Math.max(0, available));
}

/**
 * The limit adjustment that makes the card's available limit equal `availableLimit` (what the
 * bank shows): limit - debt - availableLimit. Negative when the Recta debt is larger than the
 * bank's. Callers validate 0 <= availableLimit <= limit.
 */
export function limitAdjustmentForAvailable(input: { limit: number; debt: number; availableLimit: number }): number {
  return roundCents(input.limit - input.debt - input.availableLimit);
}

function roundCents(value: number): number {
  return Math.round(value * 100) / 100;
}

// ============================================================================
// INVOICE PAYMENT
// ============================================================================

/**
 * Paying `amount` of a card invoice from a bank account: the bank account loses the money
 * and the card's debt drops by the same amount (balance, total and available all move).
 */
export function invoicePaymentChanges(amount: number): { sourceAccount: number; creditCard: number } {
  return { sourceAccount: -amount, creditCard: -amount };
}

/**
 * Whether an invoice payment tagged the purchases it flipped to paid (settled_by_payment_id).
 * Such payments carry their own id in that column; payments made before the column existed
 * do not, and their undo falls back to the invoice date range.
 */
export function paymentTracksSettledPurchases(payment: { id: string; settledByPaymentId: string | null }): boolean {
  return payment.settledByPaymentId === payment.id;
}

/** Undoing a payment restores both sides exactly. */
export function undoInvoicePaymentChanges(amount: number): { sourceAccount: number; creditCard: number } {
  return { sourceAccount: amount, creditCard: amount };
}
