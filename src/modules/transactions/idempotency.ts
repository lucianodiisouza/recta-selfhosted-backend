/**
 * Client-generated idempotency keys (`clientId`) for transaction writes.
 *
 * Clients with an offline outbox retry a create when the response is lost. The key is stored
 * in `transactions.client_id` (unique per household), so a retry returns the row created by
 * the first attempt instead of creating a duplicate and applying the balance change twice.
 */

export interface IdempotentResult<T> {
  result: T;
  /** true when an earlier request with the same clientId had already created it */
  replayed: boolean;
}

/** Prisma unique-constraint violation (P2002). */
export function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}

/**
 * Runs `create` unless `find` already resolves the clientId. `create` must persist the clientId
 * inside its database transaction: when two identical requests race past the lookup, the loser
 * hits the unique constraint, its transaction (balance updates included) rolls back, and it
 * returns the winner's row.
 */
export async function withClientId<T>(options: {
  clientId?: string;
  find: (clientId: string) => Promise<T | null>;
  create: () => Promise<T>;
}): Promise<IdempotentResult<T>> {
  const { clientId, find, create } = options;
  if (!clientId) {
    return { result: await create(), replayed: false };
  }

  const existing = await find(clientId);
  if (existing) {
    return { result: existing, replayed: true };
  }

  try {
    return { result: await create(), replayed: false };
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    const winner = await find(clientId);
    if (!winner) throw err;
    return { result: winner, replayed: true };
  }
}
