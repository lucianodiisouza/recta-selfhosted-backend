import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../db/prisma.js';
import { BadRequestError } from '../errors/index.js';
import { AccountType, TransactionType } from '../enums/index.js';
import {
  allocationBalanceUpdate,
  applyBalanceFieldsUpdate,
  applyNormalTransactionChange,
  creditCardAvailableLimit,
  deallocationBalanceUpdate,
  totalLimitAfterAllocation,
  totalLimitAfterDeallocation,
  transferBalanceUpdates,
} from './balance-math.js';

/**
 * Balance Service - Centralized service for managing account balances
 * Ensures invariants are maintained:
 * - available_balance >= 0
 * - allocated_balance <= total_balance
 * - total_balance = available_balance + allocated_balance
 */

export interface BalanceUpdate {
  accountId: string;
  totalBalanceChange?: number;
  availableBalanceChange?: number;
  allocatedBalanceChange?: number;
}

/**
 * Validate balance invariants for an account
 */
export async function validateBalanceInvariants(accountId: string): Promise<boolean> {
  const account = await prisma.account.findUnique({
    where: { id: accountId },
    select: {
      totalBalance: true,
      availableBalance: true,
      allocatedBalance: true,
    },
  });

  if (!account) {
    return false;
  }

  const total = account.totalBalance.toNumber();
  const available = account.availableBalance.toNumber();
  const allocated = account.allocatedBalance.toNumber();

  // Invariant 1: available_balance >= 0
  if (available < 0) {
    throw new BadRequestError(`Available balance cannot be negative for account ${accountId}`);
  }

  // Invariant 2: allocated_balance <= total_balance
  if (allocated > total) {
    throw new BadRequestError(`Allocated balance cannot exceed total balance for account ${accountId}`);
  }

  // Invariant 3: total_balance = available_balance + allocated_balance (with small tolerance for floating point)
  const sum = available + allocated;
  if (Math.abs(total - sum) > 0.01) {
    throw new BadRequestError(`Balance inconsistency detected for account ${accountId}: total=${total}, available=${available}, allocated=${allocated}`);
  }

  return true;
}

/**
 * Update account balances atomically
 * Validates invariants before and after update
 */
export async function updateAccountBalances(
  tx: Prisma.TransactionClient,
  updates: BalanceUpdate[]
): Promise<void> {
  // Validate all accounts exist and get current balances
  const accountIds = updates.map(u => u.accountId);
  const accounts = await tx.account.findMany({
    where: { id: { in: accountIds } },
    select: {
      id: true,
      totalBalance: true,
      availableBalance: true,
      allocatedBalance: true,
    },
  });

  const accountMap = new Map(accounts.map(a => [a.id, a]));

  // Validate all accounts exist
  for (const update of updates) {
    if (!accountMap.has(update.accountId)) {
      throw new BadRequestError(`Account ${update.accountId} not found`);
    }
  }

  // Calculate new balances (validating invariants) and write them
  for (const update of updates) {
    const account = accountMap.get(update.accountId)!;

    // Throws when available or allocated would go negative (see balance-math.ts).
    const next = applyBalanceFieldsUpdate(
      update.accountId,
      {
        totalBalance: account.totalBalance.toNumber(),
        availableBalance: account.availableBalance.toNumber(),
        allocatedBalance: account.allocatedBalance.toNumber(),
      },
      update
    );

    await tx.account.update({
      where: { id: update.accountId },
      data: {
        balance: { increment: next.legacyBalanceChange }, // Legacy field
        totalBalance: new Prisma.Decimal(next.totalBalance),
        availableBalance: new Prisma.Decimal(next.availableBalance),
        allocatedBalance: new Prisma.Decimal(next.allocatedBalance),
      },
    });
  }
}

/**
 * Update account balance for a normal transaction (INCOME/EXPENSE)
 * Ensures totalBalance = availableBalance + allocatedBalance
 */
export async function updateBalanceForNormalTransaction(
  tx: Prisma.TransactionClient,
  accountId: string,
  balanceChange: number
): Promise<void> {
  // Get current balances
  const account = await tx.account.findUnique({
    where: { id: accountId },
    select: {
      availableBalance: true,
      allocatedBalance: true,
    },
  });
  
  if (!account) {
    throw new BadRequestError(`Account ${accountId} not found`);
  }
  
  // available moves, allocated stays, total = available + allocated
  const next = applyNormalTransactionChange(
    {
      availableBalance: account.availableBalance.toNumber(),
      allocatedBalance: account.allocatedBalance.toNumber(),
    },
    balanceChange
  );

  await tx.account.update({
    where: { id: accountId },
    data: {
      balance: { increment: next.legacyBalanceChange }, // Legacy field
      totalBalance: new Prisma.Decimal(next.totalBalance),
      availableBalance: new Prisma.Decimal(next.availableBalance),
      // allocatedBalance remains unchanged
    },
  });
}

/**
 * Apply a transfer between accounts
 * Updates available_balance only (not total_balance)
 */
export async function applyTransfer(
  tx: Prisma.TransactionClient,
  fromAccountId: string,
  toAccountId: string,
  amount: number
): Promise<void> {
  if (fromAccountId === toAccountId) {
    throw new BadRequestError('Cannot transfer to the same account');
  }

  // Verify both accounts exist and are active
  const [fromAccount, toAccount] = await Promise.all([
    tx.account.findFirst({
      where: { id: fromAccountId, isActive: true },
      select: { id: true, availableBalance: true, type: true },
    }),
    tx.account.findFirst({
      where: { id: toAccountId, isActive: true },
      select: { id: true, availableBalance: true, type: true },
    }),
  ]);

  if (!fromAccount) {
    throw new BadRequestError('Source account not found or inactive');
  }

  if (!toAccount) {
    throw new BadRequestError('Destination account not found or inactive');
  }

  // Verify sufficient available balance (only for non-credit accounts)
  if (fromAccount.type !== AccountType.CREDIT) {
    const currentAvailable = fromAccount.availableBalance.toNumber();
    if (currentAvailable < amount) {
      throw new BadRequestError('Insufficient available balance');
    }
  }

  // Apply transfer: debit from source, credit to destination.
  //
  // Each account's total_balance moves with its available_balance: the invariant is
  // total = available + allocated PER ACCOUNT, and a transfer really does change how much
  // each side holds. The household's patrimony is still untouched because the two changes
  // cancel out (-amount + amount = 0) when the accounts are summed.
  //
  // Keeping total_balance frozen here (as it used to be) broke the invariant: money moved
  // into, say, an investment account showed up as "available R$ 1.000 / total R$ 0", and
  // every screen that reads total_balance reported the account as empty.
  const legs = transferBalanceUpdates(amount);
  await updateAccountBalances(tx, [
    { accountId: fromAccountId, ...legs.from },
    { accountId: toAccountId, ...legs.to },
  ]);
}

/**
 * Apply an allocation (move from available to allocated)
 * Also updates credit card limit if related to a credit card
 */
export async function applyAllocation(
  tx: Prisma.TransactionClient,
  accountId: string,
  creditCardId: string,
  amount: number
): Promise<void> {
  // Verify source account exists and has sufficient available balance
  const account = await tx.account.findFirst({
    where: { id: accountId, isActive: true },
    select: { id: true, availableBalance: true, type: true },
  });

  if (!account) {
    throw new BadRequestError('Source account not found or inactive');
  }

  if (account.type === AccountType.CREDIT) {
    throw new BadRequestError('Cannot allocate from a credit card account');
  }

  const currentAvailable = account.availableBalance.toNumber();
  if (currentAvailable < amount) {
    throw new BadRequestError('Insufficient available balance for allocation');
  }

  // Verify credit card exists
  const creditCard = await tx.account.findFirst({
    where: { id: creditCardId, type: AccountType.CREDIT, isActive: true },
    select: { id: true, creditLimit: true, totalLimit: true },
  });

  if (!creditCard) {
    throw new BadRequestError('Credit card not found or inactive');
  }

  // Apply allocation: move from available to allocated
  await updateAccountBalances(tx, [{ accountId, ...allocationBalanceUpdate(amount) }]);

  // Update credit card limits
  const newTotalLimit = totalLimitAfterAllocation(
    creditCard.totalLimit?.toNumber(),
    creditCard.creditLimit?.toNumber(),
    amount
  );

  await tx.account.update({
    where: { id: creditCardId },
    data: {
      totalLimit: new Prisma.Decimal(newTotalLimit),
      // available_limit will be recalculated based on current debt
      // available_limit = total_limit - current_debt
    },
  });
}

/**
 * Apply a deallocation (move from allocated back to available)
 * Also updates credit card limit
 */
export async function applyDeallocation(
  tx: Prisma.TransactionClient,
  accountId: string,
  creditCardId: string,
  amount: number
): Promise<void> {
  // Verify source account exists and has sufficient allocated balance
  const account = await tx.account.findFirst({
    where: { id: accountId, isActive: true },
    select: { id: true, allocatedBalance: true, type: true },
  });

  if (!account) {
    throw new BadRequestError('Source account not found or inactive');
  }

  const currentAllocated = account.allocatedBalance.toNumber();
  if (currentAllocated < amount) {
    throw new BadRequestError('Insufficient allocated balance for deallocation');
  }

  // Verify credit card exists
  const creditCard = await tx.account.findFirst({
    where: { id: creditCardId, type: AccountType.CREDIT, isActive: true },
    select: { id: true, totalLimit: true },
  });

  if (!creditCard) {
    throw new BadRequestError('Credit card not found or inactive');
  }

  // Apply deallocation: move from allocated back to available
  await updateAccountBalances(tx, [{ accountId, ...deallocationBalanceUpdate(amount) }]);

  // Update credit card limits
  const newTotalLimit = totalLimitAfterDeallocation(creditCard.totalLimit?.toNumber(), amount);

  await tx.account.update({
    where: { id: creditCardId },
    data: {
      totalLimit: new Prisma.Decimal(newTotalLimit),
    },
  });
}

/**
 * Pending (unpaid) INCOME/EXPENSE on a card, summed per type in the database (one row per type
 * instead of every pending purchase). Invoice payments are excluded: they carry an attachmentUrl.
 */
export async function creditCardUnpaidByType(
  tx: Prisma.TransactionClient,
  creditCardId: string,
  householdId: string
): Promise<Array<{ type: string; amount: number }>> {
  const unpaidByType = await tx.transaction.groupBy({
    by: ['type'],
    where: {
      accountId: creditCardId,
      householdId,
      paid: false,
      type: { in: [TransactionType.INCOME, TransactionType.EXPENSE] },
      attachmentUrl: null,
    },
    _sum: { amount: true },
  });
  return unpaidByType.map((g) => ({ type: g.type, amount: g._sum.amount?.toNumber() ?? 0 }));
}

/**
 * Recalculate credit card available limit
 * available_limit = total_limit - current_debt - limit_adjustment
 * (debt includes paid and unpaid transactions; limit_adjustment is the manual correction, fdbk #108)
 * 
 * CRITICAL: Must consider both:
 * - account.balance (paid transactions)
 * - unpaid transactions (paid: false) that also consume the limit
 */
export async function recalculateCreditCardLimit(
  tx: Prisma.TransactionClient,
  creditCardId: string
): Promise<void> {
  const creditCard = await tx.account.findUnique({
    where: { id: creditCardId },
    select: {
      id: true,
      type: true,
      balance: true,
      totalLimit: true,
      creditLimit: true,
      limitAdjustment: true,
      householdId: true,
    },
  });

  if (!creditCard || creditCard.type !== AccountType.CREDIT) {
    throw new BadRequestError('Account is not a credit card');
  }

  // available = limit - (paid debt from balance + unpaid expenses - unpaid credits) - adjustment
  const availableLimit = creditCardAvailableLimit({
    balance: creditCard.balance.toNumber(),
    totalLimit: creditCard.totalLimit?.toNumber(),
    creditLimit: creditCard.creditLimit?.toNumber(),
    unpaid: await creditCardUnpaidByType(tx, creditCardId, creditCard.householdId),
    limitAdjustment: creditCard.limitAdjustment.toNumber(),
  });

  await tx.account.update({
    where: { id: creditCardId },
    data: {
      availableLimit: new Prisma.Decimal(availableLimit),
    },
  });
}


/**
 * Recalculate the available limit of every credit card among `accountIds`, once per card.
 * Non-card accounts and null ids are skipped, so callers can pass every account a write touched
 * (unpaid purchases consume the limit too, so a write must recalculate even when no balance moved).
 */
export async function recalculateCreditCardLimits(
  tx: Prisma.TransactionClient,
  accountIds: Iterable<string | null | undefined>
): Promise<void> {
  const ids = [...new Set([...accountIds].filter((id): id is string => !!id))];
  if (ids.length === 0) return;
  const cards = await tx.account.findMany({
    where: { id: { in: ids }, type: AccountType.CREDIT },
    select: { id: true },
  });
  for (const card of cards) {
    await recalculateCreditCardLimit(tx, card.id);
  }
}
