import { z } from 'zod';
import { money } from '../../shared/utils/money.js';
import { paginationSchema, monthFilterSchema } from '../../shared/utils/pagination.js';
import { CategoryName, TransactionType } from '../../shared/enums/index.js';
import { localDateSchema } from '../../shared/utils/dateSchema.js';
import { categoryNameSchema } from '../categories/categories.schema.js';

/**
 * Transaction split input (for expense sharing)
 */
export const transactionSplitInputSchema = z.object({
  userId: z.string().uuid(),
  amount: money().positive('Split amount must be positive'),
  accountId: z.string().uuid().optional(), // Account to pay from (optional, will be auto-selected if not provided)
});

export type TransactionSplitInput = z.infer<typeof transactionSplitInputSchema>;

/**
 * Create transaction request
 */
// Helper to preprocess UUID fields: convert empty string or null to undefined
const uuidOrEmpty = z.preprocess(
  (val) => (val === '' || val === null || val === undefined ? undefined : val),
  z.string().uuid().optional()
);

export const createTransactionSchema = z.object({
  householdId: z.string().uuid().optional(), // Optional - will create personal household if not provided
  type: z.nativeEnum(TransactionType).optional(), // Optional - will be inferred from category if not provided
  accountId: uuidOrEmpty, // Optional for TRANSFER/ALLOCATION, required for INCOME/EXPENSE
  categoryName: categoryNameSchema.optional(), // Optional for TRANSFER/ALLOCATION, required for INCOME/EXPENSE. Enum or "CUSTOM:uuid"
  amount: money().refine((val) => val !== 0, 'Amount cannot be zero'),
  description: z.string().max(255).optional(),
  date: localDateSchema,
  notes: z.string().max(1000).optional(),
  paid: z.boolean().default(true),
  // Transfer fields
  fromAccountId: uuidOrEmpty, // Required for TRANSFER
  toAccountId: uuidOrEmpty, // Required for TRANSFER
  // Allocation fields
  relatedEntityId: uuidOrEmpty, // Required for ALLOCATION (credit card ID)
  recurringTransactionId: uuidOrEmpty,
  installmentId: z.string().optional(),
  installmentNumber: z.number().int().positive().optional(),
  totalInstallments: z.number().int().positive().optional(),
  attachmentUrl: z.string().max(500).optional(), // URL do anexo; o marcador invoice_pay: é do servidor e é ignorado aqui (ver clientAttachmentUrl)
  // Split expense fields (only for EXPENSE transactions in shared households)
  isSplit: z.boolean().optional().default(false),
  splits: z.array(transactionSplitInputSchema).optional(), // Array of splits when isSplit is true
  clientId: z.string().uuid().optional(), // Idempotency key: a retry with the same clientId returns the existing transaction
}).refine((data) => {
  // If type is TRANSFER, fromAccountId and toAccountId are required
  if (data.type === TransactionType.TRANSFER) {
    return !!data.fromAccountId && !!data.toAccountId;
  }
  // If type is ALLOCATION, accountId and relatedEntityId are required
  if (data.type === TransactionType.ALLOCATION) {
    return !!data.accountId && !!data.relatedEntityId;
  }
  // If type is INCOME or EXPENSE, accountId and categoryName are required
  if (data.type === TransactionType.INCOME || data.type === TransactionType.EXPENSE) {
    return !!data.accountId && !!data.categoryName;
  }
  // If type is not specified, assume INCOME/EXPENSE and require accountId and categoryName
  return !!data.accountId && !!data.categoryName;
}, {
  message: 'Invalid combination of fields for transaction type',
}).refine((data) => {
  // If isSplit is true, splits array must be provided and not empty
  if (data.isSplit === true) {
    if (!data.splits || data.splits.length === 0) {
      return false;
    }
    // Validate that splits only apply to EXPENSE transactions
    // Cannot split TRANSFER, ALLOCATION, or INCOME
    if (data.type === TransactionType.TRANSFER || data.type === TransactionType.ALLOCATION || data.type === TransactionType.INCOME) {
      return false;
    }
    // If type is not specified, check categoryName to infer type (expense categories)
    const expenseCategories: CategoryName[] = [
      CategoryName.FOOD, CategoryName.TRANSPORTATION, CategoryName.HOUSING, CategoryName.HEALTHCARE,
      CategoryName.EDUCATION, CategoryName.ENTERTAINMENT, CategoryName.CLOTHING, CategoryName.UTILITIES,
      CategoryName.SUBSCRIPTIONS, CategoryName.ONLINE_SHOPPING, CategoryName.GROCERIES,
      CategoryName.RESTAURANT, CategoryName.FUEL, CategoryName.PHARMACY, CategoryName.OTHER_EXPENSES
    ];
    if (!data.type && data.categoryName) {
      // Custom categories require type to be set; system: must be expense
      if (typeof data.categoryName === 'string' && data.categoryName.startsWith('CUSTOM:')) return false;
      if (!expenseCategories.includes(data.categoryName as CategoryName)) return false;
    }
    // Validate that sum of splits equals transaction amount (with small tolerance for rounding)
    if (data.splits) {
      const totalSplits = data.splits.reduce((sum, split) => sum + split.amount, 0);
      const tolerance = 0.01; // 1 cent tolerance for rounding
      return Math.abs(totalSplits - Math.abs(data.amount)) <= tolerance;
    }
  }
  return true;
}, {
  message: 'Splits must be provided when isSplit is true, must sum to transaction amount, and only apply to EXPENSE transactions',
  path: ['splits'],
});

export type CreateTransactionInput = z.infer<typeof createTransactionSchema>;

/**
 * Update transaction request
 */
export const updateTransactionSchema = z.object({
  accountId: z.string().uuid().optional(),
  categoryName: categoryNameSchema.optional(),
  type: z.nativeEnum(TransactionType).optional(), // Allow changing transaction type (INCOME/EXPENSE)
  amount: money().refine((val) => val !== 0, 'Amount cannot be zero').optional(),
  description: z.string().max(255).optional(),
  date: z.coerce.date().optional(),
  notes: z.string().max(1000).nullable().optional(),
  paid: z.boolean().optional(),
  recurringTransactionId: z.string().uuid().nullable().optional(),
  installmentId: z.string().nullable().optional(),
  installmentNumber: z.number().int().positive().nullable().optional(),
  totalInstallments: z.number().int().positive().nullable().optional(),
  attachmentUrl: z.string().max(500).nullable().optional(), // URL do anexo; o marcador invoice_pay: é do servidor e é ignorado aqui (ver clientAttachmentUrl)
});

export type UpdateTransactionInput = z.infer<typeof updateTransactionSchema>;

/**
 * Transaction ID param
 */
export const transactionIdParamSchema = z.object({
  transactionId: z.string().uuid(),
});

export type TransactionIdParam = z.infer<typeof transactionIdParamSchema>;

/** Most categories a list filter accepts in `categoryNames`. */
export const MAX_CATEGORY_NAMES_FILTER = 20;

/**
 * `categoryNames` list filter: a comma-separated string (`FOOD,HOUSING,CUSTOM:<uuid>`), also
 * accepted as a repeated query param. Items are trimmed, empty ones dropped and duplicates
 * removed; each must be a valid category name. An empty list means no filter (undefined).
 */
export const categoryNamesFilterSchema = z
  .preprocess((value) => {
    if (value === undefined || value === null) return undefined;
    const parts = (Array.isArray(value) ? value : [value])
      .flatMap((v) => (typeof v === 'string' ? v.split(',') : [v]))
      .map((v) => (typeof v === 'string' ? v.trim() : v))
      .filter((v) => v !== '');
    const unique = [...new Set(parts)];
    return unique.length > 0 ? unique : undefined;
  }, z.array(categoryNameSchema).max(MAX_CATEGORY_NAMES_FILTER, `At most ${MAX_CATEGORY_NAMES_FILTER} categories`).optional());

/**
 * Categories a list filter selects: the union of the legacy single `categoryName` and the
 * `categoryNames` list, or undefined when neither is given (no category filter).
 */
export function selectedCategoryNames(query: { categoryName?: string; categoryNames?: string[] }): string[] | undefined {
  const names = [...new Set([...(query.categoryName ? [query.categoryName] : []), ...(query.categoryNames ?? [])])];
  return names.length > 0 ? names : undefined;
}

/**
 * List transactions query
 */
export const listTransactionsQuerySchema = paginationSchema
  .merge(monthFilterSchema)
  .extend({
    householdId: z.string().uuid().optional(), // Optional - will use personal household if not provided
    accountId: z.string().uuid().optional(),
    categoryName: categoryNameSchema.optional(), // Single category (older clients); unioned with categoryNames
    categoryNames: categoryNamesFilterSchema, // Comma-separated, matches any of them (fdbk #123)
    type: z.nativeEnum(TransactionType).optional(), // Now supports TRANSFER and ALLOCATION
    startDate: localDateSchema.optional(),
    endDate: localDateSchema.optional(),
    search: z.string().max(100).optional(),
  });

export type ListTransactionsQuery = z.infer<typeof listTransactionsQuerySchema>;

/**
 * Transaction summary query
 */
export const transactionSummaryQuerySchema = monthFilterSchema.extend({
  householdId: z.string().uuid().optional(), // Optional - will use personal household if not provided
  startDate: z.coerce.date().optional(),
  endDate: z.coerce.date().optional(),
});

export type TransactionSummaryQuery = z.infer<typeof transactionSummaryQuerySchema>;

/**
 * Batch create transactions
 */
export const batchCreateTransactionsSchema = z.object({
  householdId: z.string().uuid().optional(), // Optional - will create personal household if not provided
  transactions: z.array(
    z.object({
      accountId: z.string().uuid(),
      categoryName: categoryNameSchema,
      amount: money().refine((val) => val !== 0, 'Amount cannot be zero'),
      description: z.string().max(255).optional(),
      date: localDateSchema,
      notes: z.string().max(1000).optional(),
      paid: z.boolean().default(true),
      recurringTransactionId: z.string().uuid().optional(),
      installmentId: z.string().optional(),
      installmentNumber: z.number().int().positive().optional(),
      totalInstallments: z.number().int().positive().optional(),
      clientId: z.string().uuid().optional(), // Idempotency key per row: rows already created are skipped on retry
    })
  ).min(1).max(100),
}).refine((data) => {
  const clientIds = data.transactions.flatMap((t) => (t.clientId ? [t.clientId] : []));
  return new Set(clientIds).size === clientIds.length;
}, {
  message: 'clientId must be unique within the batch',
  path: ['transactions'],
});

export type BatchCreateTransactionsInput = z.infer<typeof batchCreateTransactionsSchema>;

/**
 * Batch delete transactions
 */
export const batchDeleteTransactionsSchema = z.object({
  householdId: z.string().uuid(),
  transactionIds: z.array(z.string().uuid()).min(1).max(100),
});

export type BatchDeleteTransactionsInput = z.infer<typeof batchDeleteTransactionsSchema>;

/**
 * Delete an installment purchase in one request (fdbk #234): every installment that shares the
 * anchor transaction's installmentId ("all"), or the anchor and the ones after it ("subsequent").
 */
export const deleteInstallmentsQuerySchema = z.object({
  scope: z.enum(['all', 'subsequent']).default('all'),
});

export type DeleteInstallmentsQuery = z.infer<typeof deleteInstallmentsQuerySchema>;
export type InstallmentDeleteScope = DeleteInstallmentsQuery['scope'];

/**
 * Pay credit card invoice request
 */
export const payInvoiceSchema = z.object({
  accountId: z.string().uuid().optional(), // Credit card account ID (from params)
  householdId: z.string().uuid().optional(), // Optional - will use personal household if not provided
  sourceAccountId: z.string().uuid(), // Conta bancária que vai pagar
  amount: money().positive().optional(), // Valor a pagar (opcional, se não fornecido usa o total da fatura)
  month: z.string().regex(/^\d{4}-\d{2}$/, 'Month must be in format YYYY-MM'), // "YYYY-MM"
  description: z.string().max(255).optional(),
  clientId: z.string().uuid().optional(), // Idempotency key: a retry returns the existing payment
});

export type PayInvoiceInput = z.infer<typeof payInvoiceSchema>;

/**
 * Credit card account ID and month params
 */
export const creditCardInvoiceParamsSchema = z.object({
  accountId: z.string().uuid(),
  month: z.string().regex(/^\d{4}-\d{2}$/, 'Month must be in format YYYY-MM'),
});

export type CreditCardInvoiceParams = z.infer<typeof creditCardInvoiceParamsSchema>;

/**
 * Undo payment params
 */
export const undoPaymentParamsSchema = z.object({
  accountId: z.string().uuid(),
  transactionId: z.string().uuid(),
});

export type UndoPaymentParams = z.infer<typeof undoPaymentParamsSchema>;

/**
 * Create transfer request
 */
export const createTransferSchema = z.object({
  householdId: z.string().uuid().optional(), // Optional - will use personal household if not provided
  fromAccountId: z.string().uuid(),
  toAccountId: z.string().uuid(),
  amount: money().positive('Amount must be positive'),
  description: z.string().max(255).optional(),
  date: localDateSchema,
  notes: z.string().max(1000).optional(),
  clientId: z.string().uuid().optional(), // Idempotency key (see createTransactionSchema)
});

export type CreateTransferInput = z.infer<typeof createTransferSchema>;

/**
 * Create allocation request
 */
export const createAllocationSchema = z.object({
  householdId: z.string().uuid().optional(), // Optional - will use personal household if not provided
  accountId: z.string().uuid(), // Source account (bank account)
  creditCardId: z.string().uuid(), // Credit card to allocate to
  amount: money().positive('Amount must be positive'),
  description: z.string().max(255).optional(),
  date: localDateSchema,
  notes: z.string().max(1000).optional(),
  clientId: z.string().uuid().optional(), // Idempotency key (see createTransactionSchema)
});

export type CreateAllocationInput = z.infer<typeof createAllocationSchema>;

/**
 * Create deallocation request
 */
export const createDeallocationSchema = z.object({
  householdId: z.string().uuid().optional(), // Optional - will use personal household if not provided
  accountId: z.string().uuid(), // Source account (bank account)
  creditCardId: z.string().uuid(), // Credit card to deallocate from
  amount: money().positive('Amount must be positive'),
  description: z.string().max(255).optional(),
  date: localDateSchema,
  notes: z.string().max(1000).optional(),
  clientId: z.string().uuid().optional(), // Idempotency key (see createTransactionSchema)
});

export type CreateDeallocationInput = z.infer<typeof createDeallocationSchema>;

/**
 * Monthly recap query
 */
export const monthlyRecapQuerySchema = z.object({
  householdId: z.string().uuid().optional(), // Optional - will use personal household if not provided
  month: z.string().regex(/^\d{4}-\d{2}$/, 'Month must be in format YYYY-MM').optional(), // Optional, defaults to current month
});

export type MonthlyRecapQuery = z.infer<typeof monthlyRecapQuerySchema>;

/**
 * Heatmap query - get daily spending for a month
 */
export const heatmapQuerySchema = z.object({
  householdId: z.string().uuid().optional(), // Optional - will use personal household if not provided
  month: z.string().regex(/^\d{4}-\d{2}$/, 'Month must be in format YYYY-MM').optional(), // Optional, defaults to current month
});

export type HeatmapQuery = z.infer<typeof heatmapQuerySchema>;



