import { randomUUID } from 'node:crypto';
import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { NotFoundError, BadRequestError, ForbiddenError, ConflictError } from '../../shared/errors/index.js';
import {
  createPaginatedResponse,
  buildPaginationArgs,
} from '../../shared/utils/pagination.js';
import { alignInstallmentDates, calendarDay, calendarParts, invoiceDueDate, invoicePeriod, monthRange, openInvoiceStart, periodDateFilter, previousMonth, type DateFilter } from '../../shared/utils/calendar-range.js';
import { CategoryType, getCategoriesByType, getCategoryColor, AccountType, TransactionType, CATEGORY_NAME_DISPLAY } from '../../shared/enums/index.js';
import { CategoryName } from '../../shared/enums/index.js';
import { isCustomCategoryName, toCustomCategoryId, toCustomCategoryName } from '../../shared/utils/categoryHelpers.js';
import { executeRecurringTransaction } from '../recurring-transactions/recurring-transactions.service.js';
import { isUniqueViolation } from './idempotency.js';
import { transactionsForAccount } from './account-filter.js';
import { clientAttachmentUrl, invoicePaymentCardId, isInvoicePayment, notInvoicePayment, notInvoicePaymentSql } from './invoice-payment.js';
import { computeInvoiceBreakdown } from './invoice-totals.js';
import { isAccountInScope, type ScopeMember } from './account-scope.js';
import { applyTransfer, applyAllocation, applyDeallocation, recalculateCreditCardLimit, recalculateCreditCardLimits, updateBalanceForNormalTransaction } from '../../shared/services/balance.service.js';
import {
  calculateBalanceChange,
  invoicePaymentChanges,
  paymentTracksSettledPurchases,
  planTransactionUpdateBalanceChanges,
  undoInvoicePaymentChanges,
} from '../../shared/services/balance-math.js';
import type {
  CreateTransactionInput,
  UpdateTransactionInput,
  ListTransactionsQuery,
  TransactionSummaryQuery,
  BatchCreateTransactionsInput,
  BatchDeleteTransactionsInput,
  InstallmentDeleteScope,
  PayInvoiceInput,
  UndoPaymentParams,
} from './transactions.schema.js';
import { selectedCategoryNames } from './transactions.schema.js';

/**
 * Run the budget alert check in the background (see checkBudgetThresholds). Loaded lazily, as
 * before, and never awaited: errors are logged, the caller's response is not delayed.
 */
function queueBudgetThresholdCheck(
  caller: string,
  ...args: [householdId: string, categoryName: string, date: Date, amount: number, type: 'INCOME' | 'EXPENSE']
): void {
  import('../notifications/budget-notifications.service.js')
    .then(({ checkBudgetThresholds }) => checkBudgetThresholds(...args))
    .catch((error) => console.error(`[${caller}] Error checking budget thresholds:`, error));
}

/**
 * Create a new transaction and update account balance
 * @param input Transaction input data
 * @param userId Optional user ID - if provided, allows using personal accounts in shared household
 */
export async function createTransaction(input: CreateTransactionInput, userId?: string) {
  // householdId must be provided (resolved in routes via ensurePersonalHousehold)
  if (!input.householdId) {
    throw new BadRequestError('householdId is required');
  }
  const householdId = input.householdId;

  const { accountId, categoryName, amount, description, date, notes } = input;

  // Verify account belongs to household (if accountId is provided)
  // If userId is provided, also allow accounts from user's personal household
  let account = null;
  if (accountId) {
    // First, try to find account in the transaction's household
    account = await prisma.account.findFirst({
      where: { id: accountId, householdId, isActive: true },
    });

    // If not found and userId is provided, try to find in user's personal household or other members' personal households
    if (!account && userId) {
      // Get user's personal household (oldest household)
      const userMemberships = await prisma.householdMember.findMany({
        where: { userId },
        include: { household: true },
        orderBy: { createdAt: 'asc' },
        take: 1,
      });

      const personalHousehold = userMemberships[0]?.household;
      const isSharedHousehold = personalHousehold && personalHousehold.id !== householdId;

      // First, try user's own personal account
      if (personalHousehold) {
        account = await prisma.account.findFirst({
          where: { 
            id: accountId, 
            householdId: personalHousehold.id, 
            isActive: true 
          },
        });
      }

      // If not found and this is a shared household, try other members' personal accounts (if they allowed access)
      if (!account && isSharedHousehold) {
        // Find which member owns this account by checking all members' personal households
        const allHouseholdMembers = await prisma.householdMember.findMany({
          where: { householdId },
          select: { userId: true, allowPersonalAccountAccess: true },
        });

        // Get personal households of members who allowed access
        const allowedMemberIds = allHouseholdMembers
          .filter(m => m.userId !== userId && m.allowPersonalAccountAccess)
          .map(m => m.userId);

        if (allowedMemberIds.length > 0) {
          const allowedPersonalHouseholds = await prisma.householdMember.findMany({
            where: {
              userId: { in: allowedMemberIds },
            },
            include: { household: true },
            orderBy: { createdAt: 'asc' },
          });

          // Get unique personal households (oldest per user)
          const personalHouseholdMap = new Map<string, string>();
          for (const membership of allowedPersonalHouseholds) {
            if (!personalHouseholdMap.has(membership.userId)) {
              personalHouseholdMap.set(membership.userId, membership.household.id);
            }
          }

          // Try to find account in allowed personal households
          const allowedPersonalHouseholdIds = Array.from(personalHouseholdMap.values());
          if (allowedPersonalHouseholdIds.length > 0) {
            account = await prisma.account.findFirst({
              where: { 
                id: accountId, 
                householdId: { in: allowedPersonalHouseholdIds },
                isActive: true 
              },
            });

            if (account) {
              // Verify the account owner has allowed access
              const accountOwnerMembership = allowedPersonalHouseholds.find(
                m => m.household.id === account!.householdId
              );
              if (!accountOwnerMembership) {
                throw new ForbiddenError('You do not have permission to use this account');
              }

              // Double-check that the owner has allowPersonalAccountAccess enabled
              const ownerMembershipInSharedHousehold = allHouseholdMembers.find(
                m => m.userId === accountOwnerMembership.userId && m.allowPersonalAccountAccess
              );
              if (!ownerMembershipInSharedHousehold) {
                throw new ForbiddenError('The account owner has not allowed others to use their personal accounts');
              }
            }
          }
        }
      }
    }

    if (!account) {
      throw new NotFoundError('Account');
    }
  }

  // Resolve transaction type: from input, or infer from category (system or custom)
  let transactionType: TransactionType.INCOME | TransactionType.EXPENSE;
  if (input.type === TransactionType.INCOME || input.type === TransactionType.EXPENSE) {
    transactionType = input.type;
  } else if (isCustomCategoryName(categoryName!)) {
    const customId = toCustomCategoryId(categoryName!)!;
    const cat = await prisma.category.findFirst({ where: { id: customId, householdId } });
    if (!cat) throw new BadRequestError('Custom category not found or does not belong to this household');
    transactionType = cat.type as TransactionType.INCOME | TransactionType.EXPENSE;
  } else {
    const isInc = getCategoriesByType(CategoryType.INCOME).includes(categoryName as any);
    transactionType = isInc ? TransactionType.INCOME : TransactionType.EXPENSE;
  }
  const isIncomeForBalance = (t: TransactionType) => t === TransactionType.INCOME;

  // Create transaction and update balance in a single transaction
  const isPaid = input.paid !== undefined ? input.paid : true;
  const isSplit = input.isSplit === true && input.splits && input.splits.length > 0;
  
  const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const transaction = await tx.transaction.create({
      data: {
        householdId,
        type: transactionType,
        accountId,
        categoryName,
        amount: new Prisma.Decimal(amount),
        description,
        date,
        notes,
        paid: isPaid,
        isSplit: isSplit,
        ...(input.recurringTransactionId && { recurringTransactionId: input.recurringTransactionId }),
        ...(input.installmentId && { installmentId: input.installmentId }),
        ...(input.installmentNumber && { installmentNumber: input.installmentNumber }),
        ...(input.totalInstallments && { totalInstallments: input.totalInstallments }),
        ...(clientAttachmentUrl(input.attachmentUrl) && { attachmentUrl: clientAttachmentUrl(input.attachmentUrl) }),
        ...(input.clientId && { clientId: input.clientId }),
      },
      include: {
        account: {
          select: { id: true, name: true, type: true },
        },
        fromAccount: {
          select: { id: true, name: true, type: true },
        },
        toAccount: {
          select: { id: true, name: true, type: true },
        },
        relatedAccount: {
          select: { id: true, name: true, type: true },
        },
        splits: {
          include: {
            user: {
              select: { id: true, email: true, displayName: true },
            },
          },
        },
      },
    });

    // Create splits if provided (for expense sharing)
    if (isSplit && input.splits && input.splits.length > 0) {
      // Verify all split users are members of the household and have EDITOR or OWNER role
      const householdMembers = await tx.householdMember.findMany({
        where: { householdId },
        select: { userId: true, role: true, sharedAccountIds: true, allowPersonalAccountAccess: true },
      });
      
      const memberMap = new Map(householdMembers.map(m => [m.userId, m]));
      
      // Validate each split member
      for (const split of input.splits) {
        const member = memberMap.get(split.userId);
        if (!member) {
          throw new BadRequestError(`User ${split.userId} is not a member of this household`);
        }
        
        // Only EDITOR and OWNER can be part of splits
        if (member.role !== 'EDITOR' && member.role !== 'OWNER') {
          throw new BadRequestError(`User ${split.userId} must be an EDITOR or OWNER to participate in splits`);
        }
        
        // A member who has not shared any account can still be part of a split: when the
        // transaction is paid, their share comes out of the transaction's own account (the
        // payer covers it) instead of failing the whole expense.

        await tx.transactionSplit.create({
          data: {
            transactionId: transaction.id,
            userId: split.userId,
            amount: new Prisma.Decimal(split.amount),
            paid: isPaid, // Mark as paid if transaction is paid
          },
        });
      }
    }

    // Cards whose limit this write changes. Unpaid purchases consume the limit too, so the
    // transaction's own card is recalculated whether or not it is paid.
    const cardsToRecalculate = new Set<string>();
    if (account?.type === AccountType.CREDIT && accountId) {
      cardsToRecalculate.add(accountId);
    }

    // Update account balance only if transaction is paid
    // transactionType is always INCOME or EXPENSE here (createTransaction doesn't handle TRANSFER/ALLOCATION)
    if (isPaid && account && categoryName && accountId) {
      // If there are splits and transaction is paid, each member should pay from their own account
      if (isSplit && input.splits && input.splits.length > 0) {
        // For each split, create a transaction in the member's personal account
        for (const split of input.splits) {
          // Get member's personal household
          const userMemberships = await tx.householdMember.findMany({
            where: { userId: split.userId },
            include: { household: true },
            orderBy: { createdAt: 'asc' },
            take: 1,
          });
          
          const personalHousehold = userMemberships[0]?.household;
          if (!personalHousehold) continue;
          
          // If accountId is provided in the split, use it (validate it belongs to the member)
          let memberAccount = null;
          
          if (split.accountId) {
            // Verify that the provided account belongs to the member's personal household
            const providedAccount = await tx.account.findFirst({
              where: {
                id: split.accountId,
                householdId: personalHousehold.id,
                isActive: true,
                type: { in: ['CHECKING', 'SAVINGS', 'CREDIT', 'CASH'] },
              },
            });
            
            if (providedAccount) {
              // Verify that this account is accessible (either shared or member's own account)
              const member = await tx.householdMember.findFirst({
                where: { householdId, userId: split.userId },
                select: { sharedAccountIds: true, allowPersonalAccountAccess: true },
              });
              
              if (member) {
                const sharedIds = member.sharedAccountIds;
                const hasSpecificSharedAccounts = Array.isArray(sharedIds) && sharedIds.length > 0 && sharedIds.every((id: unknown) => typeof id === 'string');
                const isSharedAccount = hasSpecificSharedAccounts && (sharedIds as string[]).includes(split.accountId);
                const hasPersonalAccess = member.allowPersonalAccountAccess;
                
                // Account is valid if it's explicitly shared or if personal access is allowed
                if (isSharedAccount || hasPersonalAccess) {
                  memberAccount = providedAccount;
                }
              }
            }
          }
          
          // If no accountId provided or validation failed, use auto-selection logic
          if (!memberAccount) {
            // Get member info to find shared accounts
            const member = await tx.householdMember.findFirst({
              where: { householdId, userId: split.userId },
              select: { sharedAccountIds: true, allowPersonalAccountAccess: true },
            });
            
            // Find an available shared account for this member
            const sharedIds = member?.sharedAccountIds;
            const hasSpecificSharedAccounts = Array.isArray(sharedIds) && sharedIds.length > 0 && sharedIds.every((id: unknown) => typeof id === 'string');
            
            if (hasSpecificSharedAccounts) {
              // Try to find a shared account (prefer CHECKING or SAVINGS, then CREDIT, then CASH)
              const accounts = await tx.account.findMany({
                where: {
                  id: { in: sharedIds as string[] },
                  householdId: personalHousehold.id,
                  isActive: true,
                  type: { in: ['CHECKING', 'SAVINGS', 'CREDIT', 'CASH'] },
                },
                orderBy: [
                  { type: 'asc' }, // CHECKING/SAVINGS first
                ],
              });
              memberAccount = accounts[0] || null;
            } else if (member?.allowPersonalAccountAccess) {
              // Try to find any personal account
              const accounts = await tx.account.findMany({
                where: {
                  householdId: personalHousehold.id,
                  isActive: true,
                  type: { in: ['CHECKING', 'SAVINGS', 'CREDIT', 'CASH'] },
                },
                orderBy: [
                  { type: 'asc' }, // CHECKING/SAVINGS first
                ],
              });
              memberAccount = accounts[0] || null;
            }
          }
          
          // No shared account for this member: their share comes out of the transaction's own
          // account, recorded in this household (deleteTransaction looks for it here too).
          const splitHouseholdId = memberAccount ? personalHousehold.id : householdId;
          if (!memberAccount) {
            memberAccount = account;
          }

          if (memberAccount) {
            // Create transaction for this member's split
            const splitAmount = split.amount;
            const splitBalanceChange = calculateBalanceChange(splitAmount, isIncomeForBalance(transactionType), memberAccount.type);
            
            // Create the split transaction
            await tx.transaction.create({
              data: {
                householdId: splitHouseholdId,
                type: transactionType,
                accountId: memberAccount.id,
                categoryName,
                amount: new Prisma.Decimal(splitAmount),
                description: `${description || 'Despesa compartilhada'} (parte de ${amount})`,
                date,
                notes: notes ? `${notes} - Split da transação ${transaction.id}` : `Split da transação ${transaction.id}`,
                paid: true,
                isSplit: false, // This is the individual split transaction, not the main one
              },
            });
            
            // Update member's account balance
            await updateBalanceForNormalTransaction(tx, memberAccount.id, splitBalanceChange);

            if (memberAccount.type === AccountType.CREDIT) {
              cardsToRecalculate.add(memberAccount.id);
            }
          }
        }
        
        // Don't debit from the original account if splits are used - each member pays from their own account
        // The main transaction is just a record of the split
      } else {
        // Normal transaction without splits - debit from original account
        const balanceChange = calculateBalanceChange(amount, isIncomeForBalance(transactionType), account.type);
        
        // Use helper function to ensure totalBalance = availableBalance + allocatedBalance
        await updateBalanceForNormalTransaction(tx, accountId, balanceChange);
      }
    }

    await recalculateCreditCardLimits(tx, cardsToRecalculate);

    return transaction;
  });

  // Reload transaction with splits to ensure we have fresh data
  const transactionWithSplits = await prisma.transaction.findUnique({
    where: { id: result.id },
    include: {
      account: {
        select: { id: true, name: true, type: true },
      },
      fromAccount: {
        select: { id: true, name: true, type: true },
      },
      toAccount: {
        select: { id: true, name: true, type: true },
      },
      relatedAccount: {
        select: { id: true, name: true, type: true },
      },
      splits: {
        include: {
          user: {
            select: { id: true, email: true, displayName: true },
          },
        },
      },
    },
  });

  if (!transactionWithSplits) {
    throw new NotFoundError('Transaction');
  }

  // Convert Prisma.Decimal to number for JSON serialization
  const convertedResult = {
    ...transactionWithSplits,
    amount: transactionWithSplits.amount.toNumber(),
    splits: transactionWithSplits.splits?.map(split => ({
      ...split,
      amount: split.amount.toNumber(),
    })) || [],
  };

  // Check budget thresholds and create notifications if needed (async, don't block)
  // Only check for expense transactions with a category
  // Fire-and-forget: alerts are notifications read later, so the response does not wait for
  // them, and a failure is only logged (it never fails the transaction).
  if (transactionType === TransactionType.EXPENSE && categoryName && isPaid) {
    queueBudgetThresholdCheck('createTransaction', householdId, categoryName, date, amount, transactionType);
  }

  return convertedResult;
}

/**
 * Which endpoint created a transaction. A clientId replayed on a different endpoint is a client
 * bug, so it is rejected instead of silently returning an unrelated transaction.
 */
export type ClientIdKind = 'transaction' | 'transfer' | 'allocation' | 'deallocation';

const INVOICE_PAYMENT_PREFIX = 'invoice_pay:';

function matchesClientIdKind(
  row: { type: TransactionType | string; amount: Prisma.Decimal; attachmentUrl: string | null },
  kind: ClientIdKind
): boolean {
  switch (kind) {
    case 'transaction':
      return (row.type === TransactionType.INCOME || row.type === TransactionType.EXPENSE)
        && !row.attachmentUrl?.startsWith(INVOICE_PAYMENT_PREFIX);
    case 'transfer':
      return row.type === TransactionType.TRANSFER;
    case 'allocation':
      return row.type === TransactionType.ALLOCATION && row.amount.isPositive();
    case 'deallocation':
      return row.type === TransactionType.ALLOCATION && row.amount.isNegative();
  }
}

/**
 * Find a transaction previously created with this idempotency key, in the same shape as
 * getTransaction. Scoped to the household, so callers must authorize the household first.
 */
export async function findTransactionByClientId(householdId: string, clientId: string, kind: ClientIdKind) {
  const row = await prisma.transaction.findUnique({
    where: { householdId_clientId: { householdId, clientId } },
    select: { id: true, type: true, amount: true, attachmentUrl: true },
  });
  if (!row) return null;
  if (!matchesClientIdKind(row, kind)) {
    throw new ConflictError('clientId was already used for a different kind of transaction');
  }
  return getTransaction(row.id);
}

/**
 * Find an invoice payment previously made with this idempotency key, in the payCreditCardInvoice
 * response shape. The invoice snapshot fields describe the moment of the original payment and
 * are not recomputed, so they are null on a replay.
 */
export async function findInvoicePaymentByClientId(householdId: string, creditCardId: string, clientId: string) {
  const paymentTransaction = await prisma.transaction.findUnique({
    where: { householdId_clientId: { householdId, clientId } },
  });
  if (!paymentTransaction) return null;
  if (!paymentTransaction.attachmentUrl?.startsWith(`${INVOICE_PAYMENT_PREFIX}${creditCardId}:`)) {
    throw new ConflictError('clientId was already used for a different kind of transaction');
  }
  const [creditCardAccount, sourceAccount] = await Promise.all([
    prisma.account.findFirst({ where: { id: creditCardId, householdId } }),
    paymentTransaction.accountId
      ? prisma.account.findFirst({ where: { id: paymentTransaction.accountId, householdId } })
      : null,
  ]);
  if (!creditCardAccount || !sourceAccount) {
    throw new NotFoundError('Credit card account');
  }
  return {
    paymentTransaction,
    creditCardAccount,
    sourceAccount,
    invoiceTotal: null,
    previousBalance: null,
    currentExpenses: null,
    paidAmount: paymentTransaction.amount.toNumber(),
  };
}

/**
 * Get transaction by ID
 */
export async function getTransaction(transactionId: string) {
  const transaction = await prisma.transaction.findUnique({
    where: { id: transactionId },
    include: {
      account: {
        select: { id: true, name: true, type: true },
      },
      fromAccount: {
        select: { id: true, name: true, type: true },
      },
      toAccount: {
        select: { id: true, name: true, type: true },
      },
      relatedAccount: {
        select: { id: true, name: true, type: true },
      },
      splits: {
        include: {
          user: {
            select: { id: true, email: true, displayName: true },
          },
        },
      },
    },
  });

  if (!transaction) {
    throw new NotFoundError('Transaction');
  }

  // Convert Prisma.Decimal to number for JSON serialization
  return {
    ...transaction,
    amount: transaction.amount.toNumber(),
    splits: transaction.splits?.map(split => ({
      ...split,
      amount: split.amount.toNumber(),
    })) || [],
  };
}

/**
 * Get transaction with household verification
 */
export async function getTransactionWithHousehold(
  transactionId: string,
  householdId: string
) {
  const transaction = await prisma.transaction.findFirst({
    where: {
      id: transactionId,
      householdId,
    },
    include: {
      account: {
        select: { id: true, name: true, type: true },
      },
      fromAccount: {
        select: { id: true, name: true, type: true },
      },
      toAccount: {
        select: { id: true, name: true, type: true },
      },
      relatedAccount: {
        select: { id: true, name: true, type: true },
      },
      splits: {
        include: {
          user: {
            select: { id: true, email: true, displayName: true },
          },
        },
      },
    },
  });

  if (!transaction) {
    throw new NotFoundError('Transaction');
  }

  // Convert Prisma.Decimal to number for JSON serialization
  return {
    ...transaction,
    amount: transaction.amount.toNumber(),
    splits: transaction.splits?.map(split => ({
      ...split,
      amount: split.amount.toNumber(),
    })) || [],
  };
}

/**
 * List transactions with filters and cursor-based pagination
 */
export async function listTransactions(query: ListTransactionsQuery) {
  const {
    householdId,
    accountId,
    type,
    month,
    startDate,
    endDate,
    search,
    cursor,
    limit,
  } = query;
  const categoryNames = selectedCategoryNames(query);

  const dateFilter = periodDateFilter(month, startDate, endDate);

  // Build where clause
  const where: Prisma.TransactionWhereInput = {
    householdId,
    ...(accountId && { AND: [transactionsForAccount(accountId)] }),
    ...(categoryNames && { categoryName: { in: categoryNames } }),
    // Support TransactionType filter (TRANSFER, ALLOCATION, INCOME, EXPENSE)
    ...(type && {
      type: type as TransactionType,
    }),
    ...(dateFilter && { date: dateFilter }),
    ...(search && {
      OR: [
        { description: { contains: search, mode: 'insensitive' } },
        { notes: { contains: search, mode: 'insensitive' } },
        // Busca por valor numérico
        ...(search.match(/[\d.,]/) ? (() => {
          // Remove caracteres não numéricos exceto ponto e vírgula
          const numericString = search.replace(/[^\d.,]/g, '');
          if (numericString) {
            // Normaliza vírgula para ponto
            const normalized = numericString.replace(',', '.');
            const parsed = parseFloat(normalized);
            if (!isNaN(parsed) && isFinite(parsed)) {
              const searchAmount = new Prisma.Decimal(parsed);
              // Busca tanto valores positivos quanto negativos (valor absoluto)
              return [
                { amount: { equals: searchAmount } },
                { amount: { equals: new Prisma.Decimal(-parsed) } },
              ];
            }
          }
          return [];
        })() : []),
      ],
    }),
  };

  // Get transactions with pagination. Only splits are included: the iOS, Android and web
  // clients read the flat account ids and never the nested account/fromAccount/toAccount/
  // relatedAccount objects or splits[].user, which cost one extra query each per page.
  const paginationArgs = buildPaginationArgs({ cursor, limit });
  // The web shows `total` on every page, so it is still counted (in parallel with the page).
  const [transactions, total] = await Promise.all([
    prisma.transaction.findMany({
      where,
      ...paginationArgs,
      include: {
        splits: true,
      },
      // `id` breaks ties: a batch import writes every row with the same createdAt, and without a
      // unique last key the order among them is unstable, so the id cursor skipped and repeated rows.
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
    }),
    prisma.transaction.count({ where }),
  ]);

  // Convert Prisma.Decimal to number for JSON serialization
  const convertedTransactions = transactions.map(t => ({
    ...t,
    amount: t.amount.toNumber(),
    splits: t.splits?.map(split => ({
      ...split,
      amount: split.amount.toNumber(),
    })) || [],
  }));

  return createPaginatedResponse(convertedTransactions, limit, total);
}

/**
 * Reject a balance change on any account the household can no longer reach: a member's personal
 * account after they left or stopped sharing it (see account-scope.ts). Unknown ids are skipped,
 * since a deleted account has no balance left to change.
 */
async function assertAccountsInScope(
  client: Prisma.TransactionClient | typeof prisma,
  householdId: string,
  accountIds: Array<string | null | undefined>,
  actingUserId?: string
): Promise<void> {
  const ids = [...new Set(accountIds.filter((id): id is string => !!id))];
  if (ids.length === 0) return;

  const accounts = await client.account.findMany({
    where: { id: { in: ids } },
    select: { id: true, householdId: true },
  });
  const foreign = accounts.filter((a) => a.householdId !== householdId);
  if (foreign.length === 0) return;

  const members = await client.householdMember.findMany({
    where: { householdId },
    select: { userId: true, sharedAccountIds: true, allowPersonalAccountAccess: true },
  });
  const memberships = await client.householdMember.findMany({
    where: { userId: { in: members.map((m) => m.userId) } },
    orderBy: { createdAt: 'asc' },
    select: { userId: true, householdId: true },
  });
  const personalHouseholdOf = new Map<string, string>();
  for (const m of memberships) {
    if (!personalHouseholdOf.has(m.userId)) personalHouseholdOf.set(m.userId, m.householdId);
  }
  const scopeMembers: ScopeMember[] = members.map((m) => ({
    ...m,
    personalHouseholdId: personalHouseholdOf.get(m.userId) ?? null,
  }));

  for (const account of foreign) {
    if (!isAccountInScope(account, householdId, scopeMembers, actingUserId)) {
      throw new ForbiddenError('This transaction uses an account that is no longer shared with this household');
    }
  }
}

/**
 * Update transaction
 */
export async function updateTransaction(
  transactionId: string,
  householdId: string,
  input: UpdateTransactionInput,
  actingUserId?: string
) {
  const existingTransaction = await prisma.transaction.findFirst({
    where: { id: transactionId, householdId },
  });

  if (!existingTransaction) {
    throw new NotFoundError('Transaction');
  }

  // Validate new account if provided (and different from current)
  if (input.accountId && input.accountId !== existingTransaction.accountId) {
    const account = await prisma.account.findFirst({
      where: { id: input.accountId, householdId, isActive: true },
    });
    if (!account) {
      throw new NotFoundError('Account');
    }
  }
  // Note: If accountId is null (account was deleted), we allow it - transaction remains but won't affect any account balance

  // CategoryName is validated by Zod schema, no need to check in database

  // Validate type change: cannot change between TRANSFER/ALLOCATION and INCOME/EXPENSE
  if (input.type) {
    const existingType = existingTransaction.type;
    const isExistingInternal = existingType === TransactionType.TRANSFER || existingType === TransactionType.ALLOCATION;
    const isNewInternal = input.type === TransactionType.TRANSFER || input.type === TransactionType.ALLOCATION;
    
    if (isExistingInternal !== isNewInternal) {
      throw new BadRequestError('Cannot change transaction type between internal operations (TRANSFER/ALLOCATION) and income/expense (INCOME/EXPENSE)');
    }
  }

  // Calculate balance adjustments
  const oldAmount = existingTransaction.amount.toNumber();
  const newAmount = input.amount ?? oldAmount;
  const oldAccountId = existingTransaction.accountId;
  const newAccountId = input.accountId ?? oldAccountId;
  const oldPaid = existingTransaction.paid !== false; // undefined or true = paid
  const newPaid = input.paid !== undefined ? input.paid : oldPaid;
  const paidChanged = oldPaid !== newPaid;
  const oldCategoryName = input.categoryName ?? existingTransaction.categoryName ?? CategoryName.OTHER_EXPENSES;
  const newCategoryName = input.categoryName ?? oldCategoryName;
  const oldType = existingTransaction.type;
  const newType = input.type ?? oldType;

  // Get account types for balance calculation
  let oldAccountType: string | null = null;
  let newAccountType: string | null = null;
  if (oldAccountId) {
    const oldAccount = await prisma.account.findUnique({ where: { id: oldAccountId }, select: { type: true } });
    oldAccountType = oldAccount?.type || null;
  }
  if (newAccountId && newAccountId !== oldAccountId) {
    const newAccount = await prisma.account.findUnique({ where: { id: newAccountId }, select: { type: true } });
    newAccountType = newAccount?.type || null;
  } else if (newAccountId) {
    newAccountType = oldAccountType;
  }

  // Reverse/apply/adjust the balance effect (type, paid, account and amount changes;
  // see planTransactionUpdateBalanceChanges for the case analysis)
  const balanceChanges = planTransactionUpdateBalanceChanges(
    { accountId: oldAccountId, accountType: oldAccountType, type: oldType, amount: oldAmount, paid: oldPaid },
    { accountId: newAccountId, accountType: newAccountType, type: newType, amount: newAmount, paid: newPaid }
  );
  // Metadata edits stay allowed; only a change that moves money must stay inside the household
  await assertAccountsInScope(prisma, householdId, balanceChanges.map((c) => c.accountId), actingUserId);

  const attachmentUrl = clientAttachmentUrl(input.attachmentUrl, existingTransaction.attachmentUrl);

  // Update transaction and adjust balances
  const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    for (const { accountId, change } of balanceChanges) {
      await updateBalanceForNormalTransaction(tx, accountId, change);
    }

    // Update transaction
    const transaction = await tx.transaction.update({
      where: { id: transactionId },
      data: {
        ...(input.accountId && { accountId: input.accountId }),
        ...(input.categoryName && { categoryName: input.categoryName }),
        ...(input.type && { type: input.type }), // Update type if provided
        ...(input.amount !== undefined && { amount: new Prisma.Decimal(input.amount) }),
        ...(input.description !== undefined && { description: input.description }),
        ...(input.date && { date: input.date }),
        ...(input.notes !== undefined && { notes: input.notes }),
        ...(input.paid !== undefined && { paid: input.paid }),
        ...(input.recurringTransactionId !== undefined && { recurringTransactionId: input.recurringTransactionId }),
        ...(input.installmentId !== undefined && { installmentId: input.installmentId }),
        ...(input.installmentNumber !== undefined && { installmentNumber: input.installmentNumber }),
        ...(input.totalInstallments !== undefined && { totalInstallments: input.totalInstallments }),
        ...(attachmentUrl !== undefined && { attachmentUrl }),
      },
      include: {
        account: {
          select: { id: true, name: true, type: true },
        },
      },
    });

    // Moving a purchase between cards changes both limits, paid or not
    await recalculateCreditCardLimits(tx, [oldAccountId, newAccountId]);

    return transaction;
  });

  // If transaction was marked as paid and it's from a recurring transaction on a credit card,
  // automatically process the recurring transaction for the next few months
  if (paidChanged && !oldPaid && newPaid && result.recurringTransactionId && result.account?.type === AccountType.CREDIT) {
    try {
      const recurring = await prisma.recurringTransaction.findUnique({
        where: { id: result.recurringTransactionId },
        include: { account: true },
      });

      if (recurring && recurring.isActive) {
        // Process recurring transactions for the next 6 months (or until endDate if sooner)
        const transactionDate = new Date(result.date);
        transactionDate.setHours(0, 0, 0, 0);
        const maxIterations = 6; // Process up to 6 future occurrences
        let iterationsProcessed = 0;
        
        // Start from the next occurrence after the current transaction date
        let currentDate = new Date(transactionDate);
        
        // Calculate next date based on frequency
        switch (recurring.frequency) {
          case 'DAILY':
            currentDate.setDate(currentDate.getDate() + 1);
            break;
          case 'WEEKLY':
            currentDate.setDate(currentDate.getDate() + 7);
            break;
          case 'BIWEEKLY':
            currentDate.setDate(currentDate.getDate() + 14);
            break;
          case 'MONTHLY':
            currentDate.setMonth(currentDate.getMonth() + 1);
            break;
          case 'YEARLY':
            currentDate.setFullYear(currentDate.getFullYear() + 1);
            break;
        }
        currentDate.setHours(0, 0, 0, 0);

        while (iterationsProcessed < maxIterations) {
          // Check if we've passed the end date
          if (recurring.endDate) {
            const endDate = new Date(recurring.endDate);
            endDate.setHours(0, 0, 0, 0);
            if (currentDate > endDate) {
              break;
            }
          }

          // Check if transaction for this date already exists
          const existingTransaction = await prisma.transaction.findFirst({
            where: {
              householdId,
              recurringTransactionId: recurring.id,
              date: currentDate,
            },
          });

          // Only process if transaction doesn't exist yet
          if (!existingTransaction) {
            try {
              await executeRecurringTransaction(recurring.id, householdId, { date: currentDate });
              iterationsProcessed++;
            } catch (error) {
              // If error occurs, stop processing (might be duplicate or other issue)
              break;
            }
          }

          // Calculate next date based on frequency
          switch (recurring.frequency) {
            case 'DAILY':
              currentDate.setDate(currentDate.getDate() + 1);
              break;
            case 'WEEKLY':
              currentDate.setDate(currentDate.getDate() + 7);
              break;
            case 'BIWEEKLY':
              currentDate.setDate(currentDate.getDate() + 14);
              break;
            case 'MONTHLY':
              currentDate.setMonth(currentDate.getMonth() + 1);
              break;
            case 'YEARLY':
              currentDate.setFullYear(currentDate.getFullYear() + 1);
              break;
          }
          currentDate.setHours(0, 0, 0, 0);
        }
      }
    } catch (error) {
      // Don't fail the transaction update if recurring processing fails
      // Log error but continue
      console.error('Error processing recurring transactions for credit card:', error);
    }
  }

  // Convert Prisma.Decimal to number for JSON serialization
  const convertedResult = {
    ...result,
    amount: result.amount.toNumber(),
  };

  // Check budget thresholds and create notifications if needed (async, don't block)
  // Only check for expense transactions with a category that are paid
  const finalCategoryName = newCategoryName;
  const finalTransactionType = getCategoriesByType(CategoryType.INCOME).includes(finalCategoryName as any)
    ? TransactionType.INCOME
    : TransactionType.EXPENSE;
  
  if (finalTransactionType === TransactionType.EXPENSE && finalCategoryName && newPaid) {
    const transactionDate = input.date ? new Date(input.date) : existingTransaction.date;
    queueBudgetThresholdCheck('updateTransaction', householdId, finalCategoryName, transactionDate, newAmount, finalTransactionType);
  }

  return convertedResult;
}

/**
 * Delete transaction and revert account balance
 */
export async function deleteTransaction(transactionId: string, householdId: string, actingUserId?: string) {
  const transaction = await prisma.transaction.findFirst({
    where: { id: transactionId, householdId },
    include: {
      account: {
        select: { type: true },
      },
      splits: {
        include: {
          user: {
            select: { id: true },
          },
        },
      },
    },
  });

  if (!transaction) {
    throw new NotFoundError('Transaction');
  }

  // An invoice payment moves money out of the source account AND pays down the card, flipping the
  // purchases it settles to paid. The generic path below would only refund the source account, so
  // deleting a payment from any list runs the same undo as the invoice screen.
  const paidCardId = invoicePaymentCardId(transaction.attachmentUrl);
  if (paidCardId) {
    await undoCreditCardPayment({ accountId: paidCardId, transactionId }, householdId, actingUserId);
    return;
  }

  // Delete transaction and revert balance
  // For TRANSFER and ALLOCATION, use BalanceService to revert
  // For INCOME/EXPENSE, use calculateBalanceChange
  const wasPaid = transaction.paid !== false; // undefined or true = paid
  const transactionType = transaction.type || TransactionType.INCOME; // Default to INCOME for legacy transactions
  const isSplit = transaction.isSplit === true && transaction.splits && transaction.splits.length > 0;
  
  // Reverting a paid transaction moves money back, so every account it touches must still be
  // reachable from this household. Unpaid ones never moved money and can always be deleted.
  if (wasPaid) {
    await assertAccountsInScope(
      prisma,
      householdId,
      [transaction.accountId, transaction.fromAccountId, transaction.toAccountId, transaction.relatedEntityId],
      actingUserId
    );
  }

  if (wasPaid) {
    if (transactionType === TransactionType.TRANSFER && transaction.fromAccountId && transaction.toAccountId) {
      // Reverse transfer: move balance back
      await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        await applyTransfer(tx, transaction.toAccountId!, transaction.fromAccountId!, transaction.amount.toNumber());
        await tx.transaction.delete({ where: { id: transactionId } });
      });
    } else if (transactionType === TransactionType.ALLOCATION && transaction.accountId && transaction.relatedEntityId) {
      // Reverse allocation: move from allocated back to available
      const amount = Math.abs(transaction.amount.toNumber()); // Allocation amount is positive
      await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        await applyDeallocation(tx, transaction.accountId!, transaction.relatedEntityId!, amount);
        await recalculateCreditCardLimit(tx, transaction.relatedEntityId!);
        await tx.transaction.delete({ where: { id: transactionId } });
      });
    } else if (isSplit && transaction.categoryName) {
      // Split transaction: revert balances for each participant's personal account
      await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        // Find individual split transactions in personal households
        // They have notes containing "Split da transação {transactionId}"
        // Only look where createTransaction put them: the personal household (oldest membership)
        // of each split participant, never across every household
        const splitNotePattern = `Split da transação ${transactionId}`;
        const participantIds = transaction.splits.map((split) => split.userId);
        const participantMemberships = await tx.householdMember.findMany({
          where: { userId: { in: participantIds } },
          orderBy: { createdAt: 'asc' },
          select: { userId: true, householdId: true },
        });
        const personalHouseholdIds = new Map<string, string>();
        for (const m of participantMemberships) {
          if (!personalHouseholdIds.has(m.userId)) personalHouseholdIds.set(m.userId, m.householdId);
        }
        const splitTransactions = await tx.transaction.findMany({
          where: {
            // A share the payer covered (member without a shared account) lives in this household
            householdId: { in: [...new Set([...personalHouseholdIds.values(), householdId])] },
            isSplit: false,
            notes: {
              contains: splitNotePattern,
            },
          },
          include: {
            account: {
              select: { type: true },
            },
          },
        });

        // Each participant's share came out of their personal account: only revert it while
        // that account is still shared with this household
        await assertAccountsInScope(tx, householdId, splitTransactions.map((t) => t.accountId), actingUserId);

        // Revert balance for each participant's account
        for (const splitTransaction of splitTransactions) {
          if (splitTransaction.accountId && splitTransaction.account && splitTransaction.categoryName) {
            const isInc = splitTransaction.type === TransactionType.INCOME;
            const reverseChange = -calculateBalanceChange(
              splitTransaction.amount.toNumber(),
              isInc,
              splitTransaction.account.type
            );
            
            // Revert the balance using the helper function
            await updateBalanceForNormalTransaction(tx, splitTransaction.accountId, reverseChange);
            
            // Recalculate credit card limit if it's a credit card
            if (splitTransaction.account.type === AccountType.CREDIT) {
              await recalculateCreditCardLimit(tx, splitTransaction.accountId);
            }
            
            // Delete the individual split transaction
            await tx.transaction.delete({ where: { id: splitTransaction.id } });
          }
        }

        // Delete TransactionSplit records
        await tx.transactionSplit.deleteMany({
          where: { transactionId },
        });

        // Delete the main transaction
        await tx.transaction.delete({ where: { id: transactionId } });
      });
    } else if (transaction.accountId && transaction.account && transaction.categoryName) {
      // Regular INCOME/EXPENSE transaction
      const isInc = transaction.type === TransactionType.INCOME;
      const reverseChange = -calculateBalanceChange(
        transaction.amount.toNumber(),
        isInc,
        transaction.account.type
      );
      await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        if (transaction.accountId) {
          await updateBalanceForNormalTransaction(tx, transaction.accountId, reverseChange);
          if (transaction.account && transaction.account.type === AccountType.CREDIT) {
            await recalculateCreditCardLimit(tx, transaction.accountId);
          }
        }
        await tx.transaction.delete({ where: { id: transactionId } });
      });
    } else {
      // Just delete if no account or category
      await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        // Delete TransactionSplit records if they exist
        if (isSplit) {
          await tx.transactionSplit.deleteMany({
            where: { transactionId },
          });
        }
        await tx.transaction.delete({ where: { id: transactionId } });
      });
    }
  } else {
    // Just delete if it wasn't paid (no balance to revert)
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      // Delete TransactionSplit records if they exist
      if (isSplit) {
        await tx.transactionSplit.deleteMany({
          where: { transactionId },
        });
      }
      await tx.transaction.delete({ where: { id: transactionId } });
      // An unpaid purchase still consumed the card limit: give it back
      if (transaction.account?.type === AccountType.CREDIT) {
        await recalculateCreditCardLimit(tx, transaction.accountId!);
      }
    });
  }
}

/**
 * Batch create transactions
 */
export async function batchCreateTransactions(input: BatchCreateTransactionsInput) {
  // householdId must be provided (resolved in routes via ensurePersonalHousehold)
  if (!input.householdId) {
    throw new BadRequestError('householdId is required');
  }
  const householdId = input.householdId;

  const { transactions: requested } = input;

  // Rows whose clientId already exists were created by an earlier attempt of this batch: skip
  // them so a retry only creates what is missing and never applies a balance change twice.
  // Two identical batches racing past this lookup: the loser's createMany hits the unique
  // constraint, rolls back, and is retried once against the now-visible rows.
  for (let attempt = 0; ; attempt++) {
    const clientIds = requested.flatMap((t) => (t.clientId ? [t.clientId] : []));
    const existing = clientIds.length
      ? await prisma.transaction.findMany({
          where: { householdId, clientId: { in: clientIds } },
          select: { clientId: true, type: true },
        })
      : [];
    if (existing.some((t) => t.type !== TransactionType.INCOME && t.type !== TransactionType.EXPENSE)) {
      throw new ConflictError('clientId was already used for a different kind of transaction');
    }
    const existingIds = new Set(existing.map((t) => t.clientId));
    const pending = requested.filter((t) => !t.clientId || !existingIds.has(t.clientId));
    const replayed = requested.length - pending.length;
    if (pending.length === 0) {
      return { count: 0, replayed };
    }

    try {
      const { count } = await createBatchRows(householdId, pending);
      return { count, replayed };
    } catch (err) {
      if (attempt > 0 || clientIds.length === 0 || !isUniqueViolation(err)) throw err;
    }
  }
}

async function createBatchRows(householdId: string, transactionsData: BatchCreateTransactionsInput['transactions']) {
  // Verify all accounts
  const accountIds = [...new Set(transactionsData.map((t: { accountId: string }) => t.accountId))];

  const accounts = await prisma.account.findMany({
    where: { id: { in: accountIds }, householdId, isActive: true },
  });

  if (accounts.length !== accountIds.length) {
    throw new BadRequestError('One or more accounts not found');
  }

  // One installment per invoice on a card with a closing day (fdbk #221): the clients date
  // installment k as "purchase + k months", which can put two installments in one invoice.
  transactionsData = transactionsData.slice();
  const closingDayById = new Map(
    accounts.filter((a) => a.type === 'CREDIT' && a.closingDay).map((a) => [a.id, a.closingDay!])
  );
  const installmentGroups = new Map<string, number[]>();
  transactionsData.forEach((t, i) => {
    if (!t.installmentId || !t.installmentNumber || !closingDayById.has(t.accountId)) return;
    const key = `${t.accountId}:${t.installmentId}`;
    installmentGroups.set(key, [...(installmentGroups.get(key) ?? []), i]);
  });
  for (const indexes of installmentGroups.values()) {
    const rows = indexes.map((i) => transactionsData[i]!);
    const dates = alignInstallmentDates(
      rows.map((r) => ({ date: r.date, installmentNumber: r.installmentNumber! })),
      closingDayById.get(rows[0]!.accountId)
    );
    indexes.forEach((i, k) => {
      transactionsData[i] = { ...transactionsData[i]!, date: dates[k]! };
    });
  }

  // Resolve type (and isIncome) for each row: from custom categories or system enum
  const customIds = transactionsData
    .map((t: { categoryName: string }) => t.categoryName)
    .filter((cn: string) => isCustomCategoryName(cn))
    .map((cn: string) => toCustomCategoryId(cn)!);
  const customCats = customIds.length
    ? await prisma.category.findMany({ where: { id: { in: customIds }, householdId }, select: { id: true, type: true } })
    : [];
  const customTypeMap = new Map(customCats.map((c) => [toCustomCategoryName(c.id), c.type]));

  function isIncomeForCategory(categoryName: string): boolean {
    const ct = customTypeMap.get(categoryName);
    if (ct) return ct === CategoryType.INCOME;
    return getCategoriesByType(CategoryType.INCOME).includes(categoryName as any);
  }

  // Calculate balance changes per account (only for paid transactions)
  const accountMap = new Map<string, string>();
  accounts.forEach((acc: { id: string; type: string }) => accountMap.set(acc.id, acc.type));

  const balanceChanges = new Map<string, number>();
  for (const t of transactionsData) {
    const isPaid = t.paid !== undefined ? t.paid : true;
    if (isPaid) {
      const accountType = accountMap.get(t.accountId);
      if (accountType) {
        const isInc = isIncomeForCategory(t.categoryName);
        const change = calculateBalanceChange(t.amount, isInc, accountType);
        const current = balanceChanges.get(t.accountId) || 0;
        balanceChanges.set(t.accountId, current + change);
      }
    }
  }

  // Execute batch creation
  const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const created = await tx.transaction.createMany({
      data: transactionsData.map((t) => {
        const isInc = isIncomeForCategory(t.categoryName);
        return {
          householdId,
          type: isInc ? TransactionType.INCOME : TransactionType.EXPENSE,
          accountId: t.accountId,
          categoryName: t.categoryName,
          amount: new Prisma.Decimal(t.amount),
          description: t.description,
          date: t.date,
          notes: t.notes,
          paid: t.paid !== undefined ? t.paid : true,
          ...(t.recurringTransactionId && { recurringTransactionId: t.recurringTransactionId }),
          ...(t.installmentId && { installmentId: t.installmentId }),
          ...(t.installmentNumber && { installmentNumber: t.installmentNumber }),
          ...(t.totalInstallments && { totalInstallments: t.totalInstallments }),
          ...(t.clientId && { clientId: t.clientId }),
        };
      }),
    });

    // Update all account balances (only for paid transactions)
    // Use centralized balance update function to ensure consistency
    for (const [accountId, change] of balanceChanges) {
      await updateBalanceForNormalTransaction(tx, accountId, change);
    }

    // Once per card, paid or not: unpaid purchases (e.g. future installments) consume the limit too
    await recalculateCreditCardLimits(tx, accountIds);

    return { count: created.count };
  });

  return result;
}

/**
 * Batch delete transactions
 */
export async function batchDeleteTransactions(input: BatchDeleteTransactionsInput, actingUserId?: string) {
  const { householdId, transactionIds } = input;

  // Get all transactions to calculate balance reversals
  const transactions = await prisma.transaction.findMany({
    where: {
      id: { in: transactionIds },
      householdId,
    },
    include: {
      account: {
        select: { type: true },
      },
    },
  });

  if (transactions.length === 0) {
    throw new NotFoundError('Transactions');
  }

  // Calculate balance reversals per account (only for paid transactions)
  const balanceReversals = new Map<string, number>();
  for (const t of transactions) {
    const wasPaid = t.paid !== false; // undefined or true = paid
      if (wasPaid && t.accountId && t.account && t.categoryName) {
      const isInc = t.type === TransactionType.INCOME;
      const reverseChange = -calculateBalanceChange(
        t.amount.toNumber(),
        isInc,
        t.account.type
      );
      const current = balanceReversals.get(t.accountId) || 0;
      balanceReversals.set(t.accountId, current + reverseChange);
    }
  }

  await assertAccountsInScope(prisma, householdId, Array.from(balanceReversals.keys()), actingUserId);

  // Execute batch deletion
  const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // Delete all transactions
    const deleted = await tx.transaction.deleteMany({
      where: {
        id: { in: transactions.map((t: { id: string }) => t.id) },
      },
    });

    // Revert all account balances (only for paid transactions)
    // Use centralized balance update function to ensure consistency
    for (const [accountId, change] of balanceReversals) {
      await updateBalanceForNormalTransaction(tx, accountId, change);
    }

    // Once per card, paid or not: deleted unpaid purchases give their limit back too
    await recalculateCreditCardLimits(tx, transactions.map((t) => t.accountId));

    return { count: deleted.count };
  });

  return result;
}

/**
 * Rows of one installment purchase (fdbk #234). The installmentId is client-generated (the web
 * uses a timestamp), so it is only trusted inside the anchor's household and account.
 */
export function installmentGroupWhere(
  anchor: { householdId: string; accountId: string | null; installmentId: string; installmentNumber: number | null },
  scope: InstallmentDeleteScope
): Prisma.TransactionWhereInput {
  return {
    householdId: anchor.householdId,
    accountId: anchor.accountId,
    installmentId: anchor.installmentId,
    ...(scope === 'subsequent' && anchor.installmentNumber != null && {
      installmentNumber: { gte: anchor.installmentNumber },
    }),
  };
}

/**
 * Delete a whole installment purchase (or the anchor and the installments after it) in one call
 * (fdbk #234). Deleting a 33x purchase one row at a time hit the rate limit on the web and the
 * apps could only delete one installment. Balances and card limits are reverted like
 * batchDeleteTransactions does; a split row (not created by the installment flows) still goes
 * through deleteTransaction so its participants' shares are reverted too.
 */
export async function deleteInstallmentGroup(
  transactionId: string,
  householdId: string,
  scope: InstallmentDeleteScope,
  actingUserId?: string
) {
  const anchor = await prisma.transaction.findFirst({
    where: { id: transactionId, householdId },
    select: { householdId: true, accountId: true, installmentId: true, installmentNumber: true },
  });
  if (!anchor) {
    throw new NotFoundError('Transaction');
  }
  if (!anchor.installmentId) {
    throw new BadRequestError('Transaction is not part of an installment purchase');
  }

  const rows = await prisma.transaction.findMany({
    where: installmentGroupWhere({ ...anchor, installmentId: anchor.installmentId }, scope),
    select: { id: true, isSplit: true },
  });

  const splitIds = rows.filter((r) => r.isSplit === true).map((r) => r.id);
  for (const id of splitIds) {
    await deleteTransaction(id, householdId, actingUserId);
  }

  const plainIds = rows.filter((r) => r.isSplit !== true).map((r) => r.id);
  const deleted = plainIds.length
    ? (await batchDeleteTransactions({ householdId, transactionIds: plainIds }, actingUserId)).count
    : 0;

  return { count: deleted + splitIds.length };
}

/**
 * Get transaction summary (income, expenses, balance) for a period
 */
export async function getTransactionSummary(query: TransactionSummaryQuery) {
  const { householdId, month, startDate, endDate } = query;

  const dateFilter = periodDateFilter(month, startDate, endDate);

  // Routes always resolve it; never run the aggregate across every household.
  if (!householdId) {
    throw new BadRequestError('householdId is required');
  }
  return await sumIncomeAndExpenses(householdId, dateFilter);
}

/**
 * Income/expense totals of a household in one aggregate query.
 *
 * Transfers and allocations are left out, card purchases count on their own date and invoice
 * payments are left out (they only move money to the card; fdbk #170), expenses count by
 * absolute value, and transactionCount counts every row in the period. The date bounds are
 * passed exactly as the Prisma filter did.
 */
async function sumIncomeAndExpenses(householdId: string, dateFilter?: DateFilter) {
  const reportable = notInvoicePaymentSql('t');
  const rows = await prisma.$queryRaw<Array<{ income: string; expenses: string; count: number }>>`
    SELECT
      COALESCE(SUM(t."amount") FILTER (WHERE t."type" = 'INCOME' AND ${reportable}), 0)::text AS "income",
      COALESCE(SUM(ABS(t."amount")) FILTER (WHERE t."type" = 'EXPENSE' AND ${reportable}), 0)::text AS "expenses",
      COUNT(*)::int AS "count"
    FROM "transactions" t
    WHERE t."household_id" = ${householdId}::uuid
      ${dateFilter?.gte ? Prisma.sql`AND t."date" >= ${dateFilter.gte}` : Prisma.empty}
      ${dateFilter?.lt ? Prisma.sql`AND t."date" < ${dateFilter.lt}` : Prisma.empty}
      ${dateFilter?.lte ? Prisma.sql`AND t."date" <= ${dateFilter.lte}` : Prisma.empty}
  `;
  const income = Number(rows[0]?.income ?? 0);
  const expenses = Number(rows[0]?.expenses ?? 0);
  return {
    income,
    expenses,
    balance: income - expenses,
    transactionCount: rows[0]?.count ?? 0,
  };
}

/**
 * Get spending by category for a period
 */
export async function getSpendingByCategory(query: TransactionSummaryQuery) {
  const { householdId, month, startDate, endDate } = query;

  const dateFilter = periodDateFilter(month, startDate, endDate);

  const expenseSystem = getCategoriesByType(CategoryType.EXPENSE);
  const customExpense = await prisma.category.findMany({
    where: { householdId, type: CategoryType.EXPENSE },
    select: { id: true, color: true },
  });
  const expenseCategoryNames = [...expenseSystem, ...customExpense.map((c) => toCustomCategoryName(c.id))];
  const customColorMap = new Map(customExpense.map((c) => [toCustomCategoryName(c.id), c.color ?? '#64748B']));

  const result = await prisma.transaction.groupBy({
    by: ['categoryName'],
    where: {
      householdId,
      ...(dateFilter && { date: dateFilter }),
      categoryName: { in: expenseCategoryNames },
      // Card purchases are already here; their invoice payment would count them twice (fdbk #170).
      ...notInvoicePayment,
    },
    _sum: {
      amount: true,
    },
    _count: true,
    orderBy: {
      _sum: {
        amount: 'asc', // Most negative (highest spending) first
      },
    },
  });

  return result.map((r) => {
    if (!r.categoryName) return null;
    const color = isCustomCategoryName(r.categoryName)
      ? (customColorMap.get(r.categoryName) ?? '#64748B')
      : getCategoryColor(r.categoryName as any);
    return {
      categoryName: r.categoryName,
      categoryColor: color,
      total: Math.abs(r._sum?.amount?.toNumber() || 0),
      count: r._count,
    };
  }).filter((r): r is { categoryName: string; categoryColor: string; total: number; count: number } => r !== null);
}

/**
 * Get monthly recap with insights and statistics
 */
export async function getMonthlyRecap(query: { householdId: string; month?: string }) {
  const { householdId, month } = query;

  // Determine month to analyze (default to current month)
  let targetMonth: string;
  if (month) {
    targetMonth = month;
  } else {
    const now = new Date();
    targetMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  }

  const dateFilter = monthRange(targetMonth);
  // Previous month for comparison
  const prevDateFilter = monthRange(previousMonth(targetMonth));

  // Get all transactions for the month (only the columns the recap reads)
  const transactions = await prisma.transaction.findMany({
    where: {
      householdId,
      date: dateFilter,
    },
    select: {
      type: true,
      amount: true,
      description: true,
      categoryName: true,
      date: true,
      attachmentUrl: true,
    },
    orderBy: {
      date: 'desc',
    },
  });

  // Calculate current month stats
  let income = 0;
  let expenses = 0;
  const categoryTotals = new Map<string, { total: number; count: number }>();
  let largestExpense: { amount: number; description: string | null; categoryName: string | null; date: Date } | null = null;

  for (const t of transactions) {
    if (t.type === TransactionType.TRANSFER || t.type === TransactionType.ALLOCATION) {
      continue;
    }
    
    // Card purchases count; the invoice payment only moves money to the card (fdbk #170)
    if (isInvoicePayment(t.attachmentUrl)) {
      continue;
    }
    
    const amount = t.amount.toNumber();
    
    if (t.type === TransactionType.INCOME) {
      income += amount;
    } else if (t.type === TransactionType.EXPENSE) {
      const absAmount = Math.abs(amount);
      expenses += absAmount;
      
      // Track largest expense
      if (!largestExpense || absAmount > largestExpense.amount) {
        largestExpense = {
          amount: absAmount,
          description: t.description,
          categoryName: t.categoryName,
          date: t.date,
        };
      }
      
      // Track category totals
      if (t.categoryName) {
        const current = categoryTotals.get(t.categoryName) || { total: 0, count: 0 };
        categoryTotals.set(t.categoryName, {
          total: current.total + absAmount,
          count: current.count + 1,
        });
      }
    }
  }

  // Previous month totals for comparison: same rules, summed in SQL
  const { income: prevIncome, expenses: prevExpenses } = await sumIncomeAndExpenses(householdId, prevDateFilter);

  // Get custom categories for color mapping
  const customExpense = await prisma.category.findMany({
    where: { householdId, type: CategoryType.EXPENSE },
    select: { id: true, name: true, color: true },
  });
  const customColorMap = new Map(customExpense.map((c) => [toCustomCategoryName(c.id), c.color ?? '#64748B']));
  const customNameMap = new Map(customExpense.map((c) => [toCustomCategoryName(c.id), c.name]));

  // Find top category
  let topCategory: { categoryName: string; categoryDisplayName: string; total: number; count: number; color: string } | null = null;
  for (const [categoryName, data] of categoryTotals.entries()) {
    if (!topCategory || data.total > topCategory.total) {
      const color = isCustomCategoryName(categoryName)
        ? (customColorMap.get(categoryName) ?? '#64748B')
        : getCategoryColor(categoryName as any);
      const displayName = isCustomCategoryName(categoryName)
        ? (customNameMap.get(categoryName) ?? categoryName)
        : (CATEGORY_NAME_DISPLAY[categoryName as CategoryName] || categoryName);
      
      topCategory = {
        categoryName,
        categoryDisplayName: displayName,
        total: data.total,
        count: data.count,
        color,
      };
    }
  }

  // Calculate insights
  const balance = income - expenses;
  const prevBalance = prevIncome - prevExpenses;
  const incomeChange = prevIncome > 0 ? ((income - prevIncome) / prevIncome) * 100 : 0;
  const expenseChange = prevExpenses > 0 ? ((expenses - prevExpenses) / prevExpenses) * 100 : 0;
  const balanceChange = prevBalance !== 0 ? ((balance - prevBalance) / Math.abs(prevBalance)) * 100 : 0;

  // Get category name for largest expense
  let largestExpenseCategoryName: string | null = null;
  if (largestExpense?.categoryName) {
    if (isCustomCategoryName(largestExpense.categoryName)) {
      largestExpenseCategoryName = customNameMap.get(largestExpense.categoryName) || largestExpense.categoryName;
    } else {
      largestExpenseCategoryName = CATEGORY_NAME_DISPLAY[largestExpense.categoryName as CategoryName] || largestExpense.categoryName;
    }
  }

  return {
    month: targetMonth,
    summary: {
      income,
      expenses,
      balance,
      transactionCount: transactions.length,
    },
    comparison: {
      incomeChange: Math.round(incomeChange * 100) / 100,
      expenseChange: Math.round(expenseChange * 100) / 100,
      balanceChange: Math.round(balanceChange * 100) / 100,
      prevIncome,
      prevExpenses,
      prevBalance,
    },
    topCategory: topCategory || null,
    largestExpense: largestExpense ? {
      amount: largestExpense.amount,
      description: largestExpense.description || 'Sem descrição',
      categoryName: largestExpenseCategoryName,
      date: largestExpense.date,
    } : null,
    categoryBreakdown: Array.from(categoryTotals.entries())
      .map(([categoryName, data]) => {
        const color = isCustomCategoryName(categoryName)
          ? (customColorMap.get(categoryName) ?? '#64748B')
          : getCategoryColor(categoryName as any);
        const displayName = isCustomCategoryName(categoryName)
          ? (customNameMap.get(categoryName) ?? categoryName)
          : (CATEGORY_NAME_DISPLAY[categoryName as CategoryName] || categoryName);
        
        return {
          categoryName,
          categoryDisplayName: displayName,
          total: data.total,
          count: data.count,
          color,
        };
      })
      .sort((a, b) => b.total - a.total)
      .slice(0, 5), // Top 5 categories
  };
}

/**
 * Get daily spending heatmap data for a month
 * Uses database aggregation for optimal performance
 */
export async function getSpendingHeatmap(householdId: string, month?: string) {
  // Default to current month if not provided
  const targetMonth = month || `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;
  
  const [year, monthNum] = targetMonth.split('-').map(Number);
  const { gte: monthStart, lt: nextMonthStart } = monthRange(targetMonth);

  // Use raw SQL for efficient aggregation by day
  // This groups expenses by day of month and sums them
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

  // Convert to the expected format and fill in missing days
  const daysInMonth = new Date(year, monthNum, 0).getDate();
  const spendingMap = new Map<number, number>();
  
  for (const row of dailySpending) {
    spendingMap.set(row.day, parseFloat(row.amount));
  }

  // Build complete array with all days of the month
  const data: Array<{ day: number; amount: number }> = [];
  let total = 0;
  
  for (let day = 1; day <= daysInMonth; day++) {
    const amount = spendingMap.get(day) || 0;
    data.push({ day, amount });
    total += amount;
  }

  return {
    month: targetMonth,
    data,
    total,
    daysInMonth,
  };
}

/** Today as a calendar day (UTC midnight), the same day openInvoiceStart reads. */
function todayCalendarDay(): Date {
  const { year, month, day } = calendarParts(new Date());
  return calendarDay(year, month, day);
}

/**
 * Calculate credit card invoice for a specific month
 */
export async function calculateCreditCardInvoice(
  accountId: string,
  month: string,
  householdId: string,
  pagination?: { limit?: number; cursor?: string }
) {
  // Verify account is a credit card
  const account = await prisma.account.findFirst({
    where: { id: accountId, householdId, isActive: true },
  });

  if (!account) {
    throw new NotFoundError('Account');
  }

  if (account.type !== AccountType.CREDIT) {
    throw new BadRequestError('Account is not a credit card');
  }

  const [year, monthNum] = month.split('-').map(Number);
  // Com closingDay: do dia de fechamento do mês anterior até a véspera do fechamento deste mês
  // (fecha dia 7, fatura 2024-02 = 7/jan a 6/fev). Sem closingDay: o mês inteiro.
  const period = invoicePeriod(month, account.closingDay);

  // Payments of this invoice carry `invoice_pay:<cardId>:<year>-<zeroBasedMonth>`
  const monthKey = `${year}-${monthNum - 1}`;
  const technicalIdentifier = `invoice_pay:${accountId}:${monthKey}`;

  const {
    previousBalance,
    currentNetExpenses,
    currentPayments,
    currentPaymentsTotal,
  } = await computeInvoiceBreakdown(prisma, {
    accountId,
    householdId,
    cardBalance: account.balance.toNumber(),
    period,
    technicalIdentifier,
    openInvoiceStart: openInvoiceStart(new Date(), account.closingDay),
    dueDate: invoiceDueDate(month, account.closingDay, account.dueDay),
    today: todayCalendarDay(),
  });

  // Total invoice = previous balance + current net expenses (expenses - income) - current payments
  const invoiceTotal = previousBalance + currentNetExpenses - currentPaymentsTotal;

  // Get invoice transactions (purchases + payments) with pagination
  const limit = pagination?.limit || 50;
  const whereClause = {
    OR: [
      {
        accountId,
        householdId,
        date: period,
      },
      {
        householdId,
        attachmentUrl: technicalIdentifier,
      },
    ],
  };

  // Same order as the transaction list. With `date` alone, rows of the same day came back in an
  // arbitrary order, so the id cursor could repeat or skip them across pages.
  const invoiceOrder: Prisma.TransactionOrderByWithRelationInput[] = [
    { date: 'desc' },
    { createdAt: 'desc' },
    { id: 'desc' },
  ];
  const allInvoiceTransactions = pagination?.cursor
    ? await prisma.transaction.findMany({
        where: whereClause,
        orderBy: invoiceOrder,
        take: limit + 1,
        cursor: { id: pagination.cursor },
        skip: 1,
      })
    : await prisma.transaction.findMany({
        where: whereClause,
        orderBy: invoiceOrder,
        take: limit + 1,
      });

  // Check if there are more transactions
  const hasMore = allInvoiceTransactions.length > limit;
  const transactions = hasMore ? allInvoiceTransactions.slice(0, limit) : allInvoiceTransactions;
  const nextCursor = hasMore && transactions.length > 0 ? transactions[transactions.length - 1].id : null;

  // Get total count for pagination info
  const totalCount = await prisma.transaction.count({ where: whereClause });

  return {
    data: {
      accountId,
      month,
      previousBalance,
      currentExpenses: currentNetExpenses, // Net expenses (expenses - income)
      currentPayments: currentPaymentsTotal,
      total: Math.max(0, invoiceTotal),
      isPaid: currentPaymentsTotal > 0 && invoiceTotal <= 0.01,
      paymentTransactions: currentPayments,
      invoiceTransactions: transactions.map(t => ({
        ...t,
        amount: t.amount.toNumber(),
      })),
    },
    pagination: {
      nextCursor,
      hasMore,
      total: totalCount,
    },
  };
}

/**
 * Pay credit card invoice
 */
export async function payCreditCardInvoice(input: PayInvoiceInput) {
  // householdId must be provided (resolved in routes via ensurePersonalHousehold)
  if (!input.householdId) {
    throw new BadRequestError('householdId is required');
  }
  const householdId = input.householdId;

  // accountId must be provided (from route params)
  if (!input.accountId) {
    throw new BadRequestError('accountId is required');
  }
  const accountId = input.accountId;

  const { sourceAccountId, amount, month, description, clientId } = input;

  // Parse month
  const [year, monthNum] = month.split('-').map(Number);
  const monthKey = `${year}-${monthNum - 1}`;
  const technicalIdentifier = `invoice_pay:${accountId}:${monthKey}`;

  return await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // 1. Verify credit card account
    const creditCard = await tx.account.findFirst({
      where: { id: accountId, householdId, isActive: true },
    });

    if (!creditCard) {
      throw new NotFoundError('Credit card account');
    }

    if (creditCard.type !== AccountType.CREDIT) {
      throw new BadRequestError('Account is not a credit card');
    }

    // 2. Verify source account
    const sourceAccount = await tx.account.findFirst({
      where: { id: sourceAccountId, householdId, isActive: true },
    });

    if (!sourceAccount) {
      throw new NotFoundError('Source account');
    }

    if (sourceAccount.type === AccountType.CREDIT) {
      throw new BadRequestError('Cannot pay invoice from credit card');
    }

    // 3. Calculate invoice (inline calculation to avoid nested transactions)
    const period = invoicePeriod(month, creditCard.closingDay);

    const {
      previousBalance: invoicePreviousBalance,
      currentNetExpenses: invoiceCurrentNetExpenses,
      currentPaymentsTotal: invoiceCurrentPaymentsTotal,
    } = await computeInvoiceBreakdown(tx, {
      accountId,
      householdId: householdId!,
      cardBalance: creditCard.balance.toNumber(),
      period,
      technicalIdentifier,
      openInvoiceStart: openInvoiceStart(new Date(), creditCard.closingDay),
      dueDate: invoiceDueDate(month, creditCard.closingDay, creditCard.dueDay),
      today: todayCalendarDay(),
    });

    // Total restante = saldo anterior + despesas líquidas do período (expenses - income) - pagamentos já feitos neste período
    const invoiceRemaining = Math.max(
      0,
      invoicePreviousBalance + invoiceCurrentNetExpenses - invoiceCurrentPaymentsTotal
    );

    const invoice = {
      total: invoiceRemaining,
      previousBalance: invoicePreviousBalance,
      currentExpenses: invoiceCurrentNetExpenses, // Net expenses (expenses - income)
    };

    // 4. Determine amount to pay: se amount não informado, usar o restante da fatura
    const amountToPay = amount ?? invoice.total;

    if (amountToPay <= 0) {
      throw new BadRequestError('Payment amount must be greater than zero');
    }

    // 5. Create payment transaction in source account (EXPENSE: saída da conta para pagar a fatura)
    // It carries its own id in settledByPaymentId: undo then restores only the purchases tagged in step 8
    const paymentId = randomUUID();
    const paymentTransaction = await tx.transaction.create({
      data: {
        id: paymentId,
        settledByPaymentId: paymentId,
        householdId: householdId!,
        type: TransactionType.EXPENSE,
        accountId: sourceAccountId,
        categoryName: CategoryName.OTHER_EXPENSES,
        amount: new Prisma.Decimal(amountToPay),
        description: description || `Pagamento de fatura - ${month}`,
        date: new Date(),
        paid: true,
        attachmentUrl: technicalIdentifier,
        ...(clientId && { clientId }),
      },
    });

    // Structured log so the payment's technical identifier can be compared against
    // the frontend invoice filter (CreditCards.tsx builds the same
    // `invoice_pay:${cardId}:${year}-${zeroBasedMonth}` string). If the frontend
    // does not surface this payment, compare `technicalIdentifier` and `paymentDate`
    // below with the month bucket being viewed: a payment is stored with today's date,
    // so paying an invoice in a later month lands it outside that month's bucket.
    console.info('[payCreditCardInvoice] payment recorded', JSON.stringify({
      householdId,
      creditCardAccountId: accountId,
      sourceAccountId,
      requestedMonth: month,
      monthKey,
      technicalIdentifier,
      paymentTransactionId: paymentTransaction.id,
      paymentDate: paymentTransaction.date.toISOString(),
      invoicePeriodStart: period.gte.toISOString(),
      invoicePeriodEndExclusive: period.lt.toISOString(),
      amountToPay,
      invoiceRemainingBeforePayment: invoiceRemaining,
    }));

    const paymentChanges = invoicePaymentChanges(amountToPay);

    // 6. Update source account balance (decrease available balance)
    await tx.account.update({
      where: { id: sourceAccountId },
      data: {
        balance: { increment: paymentChanges.sourceAccount }, // Legacy field
        totalBalance: { increment: paymentChanges.sourceAccount },
        availableBalance: { increment: paymentChanges.sourceAccount },
      },
    });

    // 7. Update credit card balance (decrease debt)
    // When paying the invoice, we simply deduct the payment amount from the balance
    // The balance already reflects all purchases (both paid and unpaid when created)
    // When we pay, we're reducing the debt by the payment amount
    await tx.account.update({
      where: { id: accountId },
      data: {
        balance: { increment: paymentChanges.creditCard }, // Legacy field
        totalBalance: { increment: paymentChanges.creditCard },
        availableBalance: { increment: paymentChanges.creditCard },
      },
    });
    
    // Recalculate credit card limit after payment
    await recalculateCreditCardLimit(tx, accountId);

    // 8. Mark credit card transactions in the month as paid
    // Only unpaid transactions that are part of the invoice
    await tx.transaction.updateMany({
      where: {
        accountId,
        householdId: householdId!,
        date: period,
        paid: false,
        attachmentUrl: { equals: null }, // Only purchases, not payments
      },
      data: {
        paid: true,
        settledByPaymentId: paymentId,
      },
    });

    // 9. Get updated accounts
    const updatedCreditCard = await tx.account.findUnique({
      where: { id: accountId },
    });
    const updatedSourceAccount = await tx.account.findUnique({
      where: { id: sourceAccountId },
    });

    return {
      paymentTransaction,
      creditCardAccount: updatedCreditCard!,
      sourceAccount: updatedSourceAccount!,
      invoiceTotal: invoice.total,
      previousBalance: invoice.previousBalance,
      currentExpenses: invoice.currentExpenses,
      paidAmount: amountToPay,
    };
  });
}

/**
 * Undo credit card invoice payment
 */
export async function undoCreditCardPayment(
  input: UndoPaymentParams,
  householdId: string,
  actingUserId?: string
) {
  return await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // 1. Find the payment transaction
    const paymentTransaction = await tx.transaction.findFirst({
      where: {
        id: input.transactionId,
        householdId,
        attachmentUrl: { not: null },
      },
    });

    if (!paymentTransaction) {
      throw new NotFoundError('Payment transaction');
    }

    if (!paymentTransaction.attachmentUrl?.startsWith(`invoice_pay:${input.accountId}:`)) {
      throw new BadRequestError('Transaction is not a payment for this credit card');
    }

    // 2. Verify credit card account
    const creditCard = await tx.account.findFirst({
      where: { id: input.accountId, householdId, isActive: true },
    });

    if (!creditCard) {
      throw new NotFoundError('Credit card account');
    }

    if (creditCard.type !== AccountType.CREDIT) {
      throw new BadRequestError('Account is not a credit card');
    }

    // The refund lands on the payment's source account, which must still be reachable
    await assertAccountsInScope(tx, householdId, [paymentTransaction.accountId], actingUserId);

    // 3. Extract month from attachmentUrl
    // Format: invoice_pay:accountId:YYYY-M (where M is 0-indexed, 0-11)
    const monthMatch = paymentTransaction.attachmentUrl.match(/invoice_pay:[^:]+:(\d{4}-\d+)/);
    if (!monthMatch) {
      throw new BadRequestError('Invalid payment transaction format');
    }

    const monthKey = monthMatch[1];
    const [year, monthIndex] = monthKey.split('-').map(Number);
    // monthIndex is 0-indexed (0-11)
    const period = invoicePeriod(`${year}-${String(monthIndex + 1).padStart(2, '0')}`, creditCard.closingDay);

    // 4. Return amount to credit card balance (increase debt)
    const paymentAmount = paymentTransaction.amount.toNumber();
    const undoChanges = undoInvoicePaymentChanges(paymentAmount);
    await tx.account.update({
      where: { id: input.accountId },
      data: {
        balance: { increment: undoChanges.creditCard }, // Legacy field
        totalBalance: { increment: undoChanges.creditCard },
        availableBalance: { increment: undoChanges.creditCard },
      },
    });

    // 5. Return amount to source account balance (increase)
    if (!paymentTransaction.accountId) {
      throw new BadRequestError('Payment transaction must have a source account');
    }
    await tx.account.update({
      where: { id: paymentTransaction.accountId },
      data: {
        balance: { increment: undoChanges.sourceAccount }, // Legacy field
        totalBalance: { increment: undoChanges.sourceAccount },
        availableBalance: { increment: undoChanges.sourceAccount },
      },
    });

    // 6. Mark as unpaid only the purchases this payment flipped to paid. Purchases created as
    // paid are already in the card balance and must stay paid. Payments made before purchases
    // were tagged fall back to every paid purchase from the period start to the payment date.
    await tx.transaction.updateMany({
      where: {
        accountId: input.accountId,
        householdId,
        ...(paymentTracksSettledPurchases(paymentTransaction)
          ? { settledByPaymentId: paymentTransaction.id }
          : { date: { gte: period.gte, lte: paymentTransaction.date } }),
        paid: true,
        attachmentUrl: { equals: null }, // Only purchases, not payments
      },
      data: {
        paid: false,
        settledByPaymentId: null,
      },
    });

    // Recalculate the limit only now: the purchases flipped back to unpaid above consume it too
    await recalculateCreditCardLimit(tx, input.accountId);

    // 7. Delete the payment transaction
    await tx.transaction.delete({
      where: { id: input.transactionId },
    });

    // 8. Get updated accounts
    const updatedCreditCard = await tx.account.findUnique({
      where: { id: input.accountId },
    });
    const updatedSourceAccount = await tx.account.findUnique({
      where: { id: paymentTransaction.accountId! },
    });

    return {
      creditCardAccount: updatedCreditCard!,
      sourceAccount: updatedSourceAccount!,
      undoneTransaction: paymentTransaction,
    };
  });
}

/**
 * Create a transfer transaction between accounts
 * Transfer does not affect total balance (patrimony), only moves available balance
 */
export async function createTransfer(input: {
  householdId: string;
  fromAccountId: string;
  toAccountId: string;
  amount: number;
  description?: string;
  date: Date;
  notes?: string;
  clientId?: string;
}) {
  const { householdId, fromAccountId, toAccountId, amount, description, date, notes, clientId } = input;

  if (fromAccountId === toAccountId) {
    throw new BadRequestError('Cannot transfer to the same account');
  }

  // Verify both accounts belong to household and are active
  const [fromAccount, toAccount] = await Promise.all([
    prisma.account.findFirst({
      where: { id: fromAccountId, householdId, isActive: true },
      select: { id: true, name: true, type: true },
    }),
    prisma.account.findFirst({
      where: { id: toAccountId, householdId, isActive: true },
      select: { id: true, name: true, type: true },
    }),
  ]);

  if (!fromAccount) {
    throw new NotFoundError('Source account');
  }

  if (!toAccount) {
    throw new NotFoundError('Destination account');
  }

  // Verify currencies match
  const [fromAccountFull, toAccountFull] = await Promise.all([
    prisma.account.findUnique({ where: { id: fromAccountId }, select: { currency: true } }),
    prisma.account.findUnique({ where: { id: toAccountId }, select: { currency: true } }),
  ]);

  if (fromAccountFull?.currency !== toAccountFull?.currency) {
    throw new BadRequestError('Cannot transfer between accounts with different currencies');
  }

  // Create transfer transaction and update balances
  const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // Apply transfer (updates available_balance only)
    await applyTransfer(tx, fromAccountId, toAccountId, amount);

    // Create transfer transaction record
    const transferDescription = description || `${fromAccount.name} → ${toAccount.name}`;
    const transaction = await tx.transaction.create({
      data: {
        householdId,
        type: TransactionType.TRANSFER,
        categoryName: CategoryName.TRANSFER,
        fromAccountId,
        toAccountId,
        amount: new Prisma.Decimal(amount),
        description: transferDescription,
        date,
        notes: notes || `Transfer from ${fromAccount.name} to ${toAccount.name}`,
        paid: true, // Transfers are always considered "paid"
        ...(clientId && { clientId }),
      },
      include: {
        fromAccount: {
          select: { id: true, name: true, type: true },
        },
        toAccount: {
          select: { id: true, name: true, type: true },
        },
      },
    });

    return transaction;
  });

  // Convert Prisma.Decimal to number for JSON serialization
  return {
    ...result,
    amount: result.amount.toNumber(),
  };
}

/**
 * Create an allocation transaction (allocate balance to credit card limit)
 * Allocation moves balance from available to allocated and increases credit card limit
 */
export async function createAllocation(input: {
  householdId: string;
  accountId: string;
  creditCardId: string;
  amount: number;
  description?: string;
  date: Date;
  notes?: string;
  clientId?: string;
}) {
  const { householdId, accountId, creditCardId, amount, description, date, notes, clientId } = input;

  if (accountId === creditCardId) {
    throw new BadRequestError('Cannot allocate from account to itself');
  }

  // Verify accounts belong to household
  const [account, creditCard] = await Promise.all([
    prisma.account.findFirst({
      where: { id: accountId, householdId, isActive: true },
      select: { id: true, name: true, type: true },
    }),
    prisma.account.findFirst({
      where: { id: creditCardId, householdId, type: AccountType.CREDIT, isActive: true },
      select: { id: true, name: true, type: true },
    }),
  ]);

  if (!account) {
    throw new NotFoundError('Source account');
  }

  if (!creditCard) {
    throw new NotFoundError('Credit card account');
  }

  if (account.type === AccountType.CREDIT) {
    throw new BadRequestError('Cannot allocate from a credit card account');
  }

  // Create allocation transaction and update balances
  const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // Apply allocation (moves from available to allocated, updates credit card limit)
    await applyAllocation(tx, accountId, creditCardId, amount);

    // Recalculate credit card available limit
    await recalculateCreditCardLimit(tx, creditCardId);

    // Create allocation transaction record
    const allocationDescription = description || `${account.name} → ${creditCard.name}`;
    const transaction = await tx.transaction.create({
      data: {
        householdId,
        type: TransactionType.ALLOCATION,
        categoryName: CategoryName.ALLOCATION,
        accountId,
        relatedEntityId: creditCardId,
        amount: new Prisma.Decimal(amount),
        description: allocationDescription,
        date,
        notes: notes || `Allocation from ${account.name} to ${creditCard.name} limit`,
        paid: true, // Allocations are always considered "paid"
        ...(clientId && { clientId }),
      },
      include: {
        account: {
          select: { id: true, name: true, type: true },
        },
        relatedAccount: {
          select: { id: true, name: true, type: true },
        },
      },
    });

    return transaction;
  });

  // Convert Prisma.Decimal to number for JSON serialization
  return {
    ...result,
    amount: result.amount.toNumber(),
  };
}

/**
 * Create a deallocation transaction (deallocate balance from credit card limit)
 * Deallocation moves balance from allocated back to available and decreases credit card limit
 */
export async function createDeallocation(input: {
  householdId: string;
  accountId: string;
  creditCardId: string;
  amount: number;
  description?: string;
  date: Date;
  notes?: string;
  clientId?: string;
}) {
  const { householdId, accountId, creditCardId, amount, description, date, notes, clientId } = input;

  // Verify accounts belong to household
  const [account, creditCard] = await Promise.all([
    prisma.account.findFirst({
      where: { id: accountId, householdId, isActive: true },
      select: { id: true, name: true, type: true },
    }),
    prisma.account.findFirst({
      where: { id: creditCardId, householdId, type: AccountType.CREDIT, isActive: true },
      select: { id: true, name: true, type: true },
    }),
  ]);

  if (!account) {
    throw new NotFoundError('Source account');
  }

  if (!creditCard) {
    throw new NotFoundError('Credit card account');
  }

  // Create deallocation transaction and update balances
  const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // Apply deallocation (moves from allocated back to available, updates credit card limit)
    await applyDeallocation(tx, accountId, creditCardId, amount);

    // Recalculate credit card available limit
    await recalculateCreditCardLimit(tx, creditCardId);

    // Create deallocation transaction record (negative amount to indicate reversal)
    const deallocationDescription = description || `${creditCard.name} → ${account.name}`;
    const transaction = await tx.transaction.create({
      data: {
        householdId,
        type: TransactionType.ALLOCATION, // Same type, but negative amount indicates deallocation
        categoryName: CategoryName.ALLOCATION,
        accountId,
        relatedEntityId: creditCardId,
        amount: new Prisma.Decimal(-amount), // Negative to indicate deallocation
        description: deallocationDescription,
        date,
        notes: notes || `Deallocation from ${creditCard.name} limit back to ${account.name}`,
        paid: true, // Deallocations are always considered "paid"
        ...(clientId && { clientId }),
      },
      include: {
        account: {
          select: { id: true, name: true, type: true },
        },
        relatedAccount: {
          select: { id: true, name: true, type: true },
        },
      },
    });

    return transaction;
  });

  // Convert Prisma.Decimal to number for JSON serialization
  return {
    ...result,
    amount: result.amount.toNumber(),
  };
}

