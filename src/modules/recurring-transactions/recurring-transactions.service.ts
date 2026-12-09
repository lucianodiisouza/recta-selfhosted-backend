import { Prisma } from '../../generated/prisma/client.js';
import { prisma } from '../../shared/db/prisma.js';
import { NotFoundError, BadRequestError } from '../../shared/errors/index.js';
import { getCategoriesByType, CategoryType, AccountType, TransactionType } from '../../shared/enums/index.js';
import { isCustomCategoryName, toCustomCategoryId } from '../../shared/utils/categoryHelpers.js';
import { updateBalanceForNormalTransaction, recalculateCreditCardLimit } from '../../shared/services/balance.service.js';
import type {
  CreateRecurringTransactionInput,
  UpdateRecurringTransactionInput,
  ListRecurringTransactionsQuery,
  ExecuteRecurringTransactionInput,
} from './recurring-transactions.schema.js';

export type RecurrenceFrequencyValue = 'DAILY' | 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY' | 'YEARLY';

/**
 * Calculate next run date based on frequency
 */
export function calculateNextRunDate(
  currentDate: Date,
  frequency: RecurrenceFrequencyValue
): Date {
  const next = new Date(currentDate);

  switch (frequency) {
    case 'DAILY':
      next.setDate(next.getDate() + 1);
      break;
    case 'WEEKLY':
      next.setDate(next.getDate() + 7);
      break;
    case 'BIWEEKLY':
      next.setDate(next.getDate() + 14);
      break;
    case 'MONTHLY':
      next.setMonth(next.getMonth() + 1);
      break;
    case 'YEARLY':
      next.setFullYear(next.getFullYear() + 1);
      break;
  }

  return next;
}

/**
 * REGRA DE NEGÓCIO CRÍTICA:
 * Criar uma recorrência NÃO cria transações antecipadamente.
 * Recorrências são apenas REGRAS de geração futura.
 * 
 * Transações reais são criadas APENAS pelo cronjob no dia do vencimento.
 * Isso garante que:
 * - Limite de cartão NÃO é consumido antecipadamente
 * - Saldos NÃO são afetados até a data de vencimento
 * - Sistema financeiro permanece previsível e consistente
 * 
 * Create a new recurring transaction (rule only, no transactions created)
 */
export async function createRecurringTransaction(
  input: CreateRecurringTransactionInput
) {
  // householdId must be provided (resolved in routes via ensurePersonalHousehold)
  if (!input.householdId) {
    throw new BadRequestError('householdId is required');
  }
  const householdId = input.householdId;

  const {
    accountId,
    categoryName,
    amount,
    description,
    frequency,
    startDate,
    endDate,
    nextRunAt,
    isActive,
  } = input;

  // Verify account belongs to household
  const account = await prisma.account.findFirst({
    where: { id: accountId, householdId, isActive: true },
  });

  if (!account) {
    throw new NotFoundError('Account');
  }

  // Validate custom category exists and belongs to household
  if (isCustomCategoryName(categoryName)) {
    const customId = toCustomCategoryId(categoryName)!;
    const cat = await prisma.category.findFirst({ where: { id: customId, householdId } });
    if (!cat) throw new BadRequestError('Custom category not found or does not belong to this household');
  }

  const recurring = await prisma.recurringTransaction.create({
    data: {
      householdId,
      accountId,
      categoryName,
      amount: new Prisma.Decimal(amount),
      description,
      frequency,
      startDate,
      endDate,
      nextRunAt,
      isActive,
    },
    include: {
      account: {
        select: { id: true, name: true, type: true },
      },
    },
  });

  // REGRA DE NEGÓCIO: Edge case de timing
  // Se a recorrência foi criada com nextRunAt = hoje (ou no passado) e startDate <= hoje,
  // processar imediatamente para não esperar até o próximo cronjob
  // Isso resolve o caso onde o usuário cria uma recorrência depois do horário do cronjob (01:00)
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  
  const nextRunAtDate = new Date(nextRunAt);
  nextRunAtDate.setHours(0, 0, 0, 0);
  
  const startDateNormalized = new Date(startDate);
  startDateNormalized.setHours(0, 0, 0, 0);
  
  const shouldProcessImmediately = 
    isActive && 
    nextRunAtDate <= today && 
    startDateNormalized <= today;

  if (shouldProcessImmediately) {
    try {
      // Verificar se já existe transação para hoje (idempotência)
      const existingTransaction = await prisma.transaction.findFirst({
        where: {
          householdId,
          recurringTransactionId: recurring.id,
          date: today,
        },
      });

      if (!existingTransaction) {
        // Processar imediatamente
        const isCreditCard = account.type === AccountType.CREDIT;
        const shouldCreateAsPaid = isCreditCard;

        await executeRecurringTransaction(recurring.id, householdId, {
          date: today,
          paid: shouldCreateAsPaid,
        });

        console.log(
          `[RecurringTransaction] ✅ Processed immediately after creation: ${recurring.id} - ` +
          `Date: ${today.toISOString().split('T')[0]} - Paid: ${shouldCreateAsPaid}`
        );
      }
    } catch (error) {
      // Não falhar a criação da recorrência se o processamento imediato falhar
      // Log do erro mas continua
      console.error(
        `[RecurringTransaction] ⚠️  Error processing immediately after creation: ${recurring.id}`,
        error
      );
    }
  }

  // Convert Prisma.Decimal to number for JSON serialization
  return {
    ...recurring,
    amount: recurring.amount.toNumber(),
  };
}

/**
 * Get recurring transaction by ID
 */
export async function getRecurringTransaction(recurringId: string) {
  const recurring = await prisma.recurringTransaction.findUnique({
    where: { id: recurringId },
    include: {
      account: {
        select: { id: true, name: true, type: true },
      },
    },
  });

  if (!recurring) {
    throw new NotFoundError('Recurring transaction');
  }

  // Convert Prisma.Decimal to number for JSON serialization
  return {
    ...recurring,
    amount: recurring.amount.toNumber(),
  };
}

/**
 * List recurring transactions for a household
 */
export async function listRecurringTransactions(
  query: ListRecurringTransactionsQuery
) {
  const { householdId, isActive } = query;

  const recurring = await prisma.recurringTransaction.findMany({
    where: {
      householdId,
      ...(isActive !== undefined && { isActive }),
    },
    include: {
      account: {
        select: { id: true, name: true, type: true },
      },
    },
    orderBy: [{ isActive: 'desc' }, { nextRunAt: 'asc' }],
  });

  // Convert Prisma.Decimal to number for JSON serialization
  return recurring.map(r => ({
    ...r,
    amount: r.amount.toNumber(),
  }));
}

/**
 * REGRA DE NEGÓCIO CRÍTICA:
 * Atualizar uma recorrência NÃO cria transações antecipadamente.
 * Apenas atualiza a REGRA de recorrência.
 * 
 * Transações reais continuam sendo criadas apenas pelo cronjob no dia do vencimento.
 * 
 * Update recurring transaction (rule only, no transactions created)
 */
export async function updateRecurringTransaction(
  recurringId: string,
  householdId: string,
  input: UpdateRecurringTransactionInput
) {
  const existing = await prisma.recurringTransaction.findFirst({
    where: { id: recurringId, householdId },
  });

  if (!existing) {
    throw new NotFoundError('Recurring transaction');
  }

  // Validate new account if provided
  if (input.accountId && input.accountId !== existing.accountId) {
    const account = await prisma.account.findFirst({
      where: { id: input.accountId, householdId, isActive: true },
    });
    if (!account) {
      throw new NotFoundError('Account');
    }
  }

  // Validate custom category exists when updating categoryName
  if (input.categoryName && isCustomCategoryName(input.categoryName)) {
    const customId = toCustomCategoryId(input.categoryName)!;
    const cat = await prisma.category.findFirst({ where: { id: customId, householdId } });
    if (!cat) throw new BadRequestError('Custom category not found or does not belong to this household');
  }

  const recurring = await prisma.recurringTransaction.update({
    where: { id: recurringId },
    data: {
      ...(input.accountId && { accountId: input.accountId }),
      ...(input.categoryName && { categoryName: input.categoryName }),
      ...(input.amount !== undefined && { amount: new Prisma.Decimal(input.amount) }),
      ...(input.description !== undefined && { description: input.description }),
      ...(input.frequency && { frequency: input.frequency }),
      ...(input.startDate && { startDate: input.startDate }),
      ...(input.endDate !== undefined && { endDate: input.endDate }),
      ...(input.nextRunAt && { nextRunAt: input.nextRunAt }),
      ...(input.isActive !== undefined && { isActive: input.isActive }),
    },
    include: {
      account: {
        select: { id: true, name: true, type: true },
      },
    },
  });

  // REGRA DE NEGÓCIO: Edge case de timing
  // Se a recorrência foi atualizada com nextRunAt = hoje (ou no passado) e startDate <= hoje,
  // processar imediatamente para não esperar até o próximo cronjob
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  
  const nextRunAtDate = new Date(recurring.nextRunAt);
  nextRunAtDate.setHours(0, 0, 0, 0);
  
  const startDateNormalized = new Date(recurring.startDate);
  startDateNormalized.setHours(0, 0, 0, 0);
  
  const shouldProcessImmediately = 
    recurring.isActive && 
    nextRunAtDate <= today && 
    startDateNormalized <= today;

  if (shouldProcessImmediately) {
    try {
      // Verificar se já existe transação para hoje (idempotência)
      const existingTransaction = await prisma.transaction.findFirst({
        where: {
          householdId,
          recurringTransactionId: recurring.id,
          date: today,
        },
      });

      if (!existingTransaction) {
        // Processar imediatamente
        const isCreditCard = recurring.account.type === AccountType.CREDIT;
        const shouldCreateAsPaid = isCreditCard;

        await executeRecurringTransaction(recurring.id, householdId, {
          date: today,
          paid: shouldCreateAsPaid,
        });

        console.log(
          `[RecurringTransaction] ✅ Processed immediately after update: ${recurring.id} - ` +
          `Date: ${today.toISOString().split('T')[0]} - Paid: ${shouldCreateAsPaid}`
        );
      }
    } catch (error) {
      // Não falhar a atualização da recorrência se o processamento imediato falhar
      // Log do erro mas continua
      console.error(
        `[RecurringTransaction] ⚠️  Error processing immediately after update: ${recurring.id}`,
        error
      );
    }
  }

  // Convert Prisma.Decimal to number for JSON serialization
  return {
    ...recurring,
    amount: recurring.amount.toNumber(),
  };
}

/**
 * Delete recurring transaction
 */
export async function deleteRecurringTransaction(
  recurringId: string,
  householdId: string
) {
  const recurring = await prisma.recurringTransaction.findFirst({
    where: { id: recurringId, householdId },
  });

  if (!recurring) {
    throw new NotFoundError('Recurring transaction');
  }

  await prisma.recurringTransaction.delete({
    where: { id: recurringId },
  });

  return { deleted: true };
}

/**
 * REGRA DE NEGÓCIO CRÍTICA:
 * Esta função é chamada APENAS pelo cronjob no dia do vencimento.
 * 
 * Cria uma transação REAL:
 * - Para cartão de crédito: paid: true (consome limite imediatamente)
 * - Para conta bancária: paid: false (pendente para revisão)
 * 
 * Atualiza lastRunDate e nextRunAt.
 * NÃO deve ser chamada manualmente pelo usuário.
 */
export async function executeRecurringTransaction(
  recurringId: string,
  householdId: string,
  input: ExecuteRecurringTransactionInput = {},
  options: {
    /**
     * Skip the card available-limit recalculation; the caller (the daily job) recalculates
     * each touched card once after its batch instead of once per recurrence.
     */
    deferCardLimitRecalculation?: boolean;
  } = {}
) {
  const recurring = await prisma.recurringTransaction.findFirst({
    where: { id: recurringId, householdId, isActive: true },
    include: {
      account: true,
    },
  });

  if (!recurring) {
    throw new NotFoundError('Recurring transaction');
  }

  const transactionDate = input.date || recurring.nextRunAt;
  const isPaid = input.paid ?? false; // Default: false (pendente)

  let isIncome: boolean;
  if (isCustomCategoryName(recurring.categoryName)) {
    const cat = await prisma.category.findFirst({
      where: { id: toCustomCategoryId(recurring.categoryName)!, householdId },
      select: { type: true },
    });
    isIncome = cat?.type === CategoryType.INCOME;
  } else {
    isIncome = getCategoriesByType(CategoryType.INCOME).includes(recurring.categoryName as any);
  }

  function calculateBalanceChange(amount: number, isInc: boolean, accountType: string): number {
    const isCreditCard = accountType === AccountType.CREDIT;
    if (isCreditCard) return isInc ? -amount : amount;
    return isInc ? amount : -amount;
  }

  // Determine transaction type
  const transactionType = isIncome ? TransactionType.INCOME : TransactionType.EXPENSE;

  // Create the actual transaction and update next run date
  const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // Create transaction
    const transaction = await tx.transaction.create({
      data: {
        householdId,
        type: transactionType,
        accountId: recurring.accountId,
        categoryName: recurring.categoryName,
        amount: recurring.amount,
        description: recurring.description || `Recurring: ${recurring.categoryName}`,
        date: transactionDate,
        notes: `Auto-generated from recurring transaction: ${recurring.id} on ${new Date().toISOString()}`,
        paid: isPaid,
        recurringTransactionId: recurring.id,
      },
      include: {
        account: {
          select: { id: true, name: true, type: true },
        },
      },
    });

    // REGRA DE NEGÓCIO: Atualizar saldo APENAS se paid: true
    // Para cartão de crédito: consome limite imediatamente
    // Para conta bancária: saldo só é atualizado quando confirmada
    if (isPaid && recurring.account) {
      const amount = recurring.amount.toNumber();
      const balanceChange = calculateBalanceChange(amount, isIncome, recurring.account.type);
      
      // Use centralized balance update function to ensure consistency
      await updateBalanceForNormalTransaction(tx, recurring.accountId, balanceChange);
    }

    // Paid or not, the occurrence consumes the card limit
    if (recurring.account?.type === AccountType.CREDIT && !options.deferCardLimitRecalculation) {
      await recalculateCreditCardLimit(tx, recurring.accountId);
    }

    // Calculate and update next run date. Launching an occurrence early ("paguei a luz no dia 5,
    // vence dia 10") keeps the schedule: the next run counts from the due date, not from the day it
    // was launched. The daily job always passes today >= nextRunAt, so it is unaffected.
    const scheduleBase = transactionDate > recurring.nextRunAt ? transactionDate : recurring.nextRunAt;
    const nextRunAt = calculateNextRunDate(scheduleBase, recurring.frequency);

    // Update lastRunDate and nextRunAt
    await tx.recurringTransaction.update({
      where: { id: recurringId },
      data: { 
        lastRunDate: transactionDate,
        nextRunAt,
      },
    });

    return {
      transaction,
      nextRunAt,
    };
  });

  return result;
}

/**
 * Get recurring transactions that are due (nextRunAt <= today)
 */
export async function getDueRecurringTransactions(householdId: string) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const due = await prisma.recurringTransaction.findMany({
    where: {
      householdId,
      isActive: true,
      nextRunAt: {
        lte: today,
      },
    },
    include: {
      account: {
        select: { id: true, name: true, type: true },
      },
    },
    orderBy: { nextRunAt: 'asc' },
  });

  return due;
}

