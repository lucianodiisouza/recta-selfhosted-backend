import type { Prisma } from '../../generated/prisma/client.js';

/**
 * Where-clause for "transactions of an account". `POST /transactions/transfers` stores a single
 * row with only fromAccountId/toAccountId (accountId null), so filtering by accountId alone hid
 * those transfers from both accounts. Rows that do carry accountId (incl. the legacy two-row
 * `/accounts/transfer`) keep matching by it only, so they are not listed twice.
 */
export function transactionsForAccount(accountId: string): Prisma.TransactionWhereInput {
  return {
    OR: [
      { accountId },
      { accountId: null, fromAccountId: accountId },
      { accountId: null, toAccountId: accountId },
    ],
  };
}
