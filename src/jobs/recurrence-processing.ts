/**
 * Daily materialization of due recurring transactions (run by the Railway cron service, see
 * processRecurrences.ts). Kept apart from the entry point so it can be tested.
 *
 * Rules (unchanged):
 * - Due = active and nextRunAt <= today.
 * - Idempotent: when a transaction for this recurrence already exists today, it only advances
 *   the schedule.
 * - Card recurrences are created paid (they consume limit), bank ones pending (paid: false).
 * - The transaction is dated today and the next run is computed from today, so an overdue
 *   recurrence produces one transaction per run and missed occurrences are not backfilled.
 * - Deactivated when the next run falls after endDate.
 *
 * Cost: due recurrences are read in id-ordered batches (keyset pagination, bounded memory), the
 * idempotency check is one query per batch, and each touched card's available limit is
 * recalculated once per batch instead of once per recurrence.
 */
import { prisma } from '../shared/db/prisma.js';
import { AccountType } from '../shared/enums/index.js';
import { recalculateCreditCardLimit } from '../shared/services/balance.service.js';
import { executeRecurringTransaction } from '../modules/recurring-transactions/recurring-transactions.service.js';

export const RECURRENCE_BATCH_SIZE = 300;

type Frequency = 'DAILY' | 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY' | 'YEARLY';

/** Next run date for a frequency (same arithmetic as the recurring-transactions service). */
export function calculateNextRunDate(currentDate: Date, frequency: Frequency): Date {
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

export interface RecurrenceRunSummary {
  due: number;
  processed: number;
  skipped: number;
  errors: Array<{ recurringId: string; error: string }>;
}

export async function processDueRecurringTransactions(
  options: { today?: Date; batchSize?: number } = {}
): Promise<RecurrenceRunSummary> {
  const today = options.today ? new Date(options.today) : new Date();
  today.setHours(0, 0, 0, 0); // Normalize to start of day
  const batchSize = options.batchSize ?? RECURRENCE_BATCH_SIZE;
  const day = today.toISOString().split('T')[0];

  console.log(`[CronJob] Starting processing at ${day}`);

  const summary: RecurrenceRunSummary = { due: 0, processed: 0, skipped: 0, errors: [] };
  let afterId: string | undefined;

  for (;;) {
    // REGRA DE NEGÓCIO: Buscar APENAS recorrências com nextRunAt <= hoje
    const batch = await prisma.recurringTransaction.findMany({
      where: {
        isActive: true,
        nextRunAt: { lte: today },
        ...(afterId && { id: { gt: afterId } }),
      },
      select: {
        id: true,
        householdId: true,
        description: true,
        frequency: true,
        startDate: true,
        endDate: true,
        account: { select: { id: true, name: true, type: true } },
      },
      orderBy: { id: 'asc' },
      take: batchSize,
    });
    if (batch.length === 0) break;
    afterId = batch[batch.length - 1].id;
    summary.due += batch.length;

    // Idempotência: which of these already have today's transaction (one query per batch)
    const alreadyCreated = new Set(
      (
        await prisma.transaction.findMany({
          where: { recurringTransactionId: { in: batch.map((r) => r.id) }, date: today },
          select: { recurringTransactionId: true, householdId: true },
        })
      )
        .filter((t) => batch.some((r) => r.id === t.recurringTransactionId && r.householdId === t.householdId))
        .map((t) => t.recurringTransactionId as string)
    );

    const cardsToRecalculate = new Set<string>();

    for (const recurring of batch) {
      try {
        if (alreadyCreated.has(recurring.id)) {
          console.log(`[CronJob] ⏭️  Skipping recurring ${recurring.id} - transaction already exists for ${day}`);
          summary.skipped++;

          // Still update nextRunAt and lastRunDate to prevent reprocessing
          const nextRunAt = calculateNextRunDate(today, recurring.frequency);
          const shouldDeactivate = recurring.endDate && nextRunAt > new Date(recurring.endDate);
          await prisma.recurringTransaction.update({
            where: { id: recurring.id },
            data: { nextRunAt, lastRunDate: today, ...(shouldDeactivate && { isActive: false }) },
          });
          continue;
        }

        // Check if today is within the recurring period
        const startDate = new Date(recurring.startDate);
        startDate.setHours(0, 0, 0, 0);
        if (today < startDate) {
          console.log(
            `[CronJob] ⏭️  Skipping recurring ${recurring.id} - startDate is ${startDate.toISOString().split('T')[0]}`
          );
          summary.skipped++;
          continue;
        }

        // REGRA DE NEGÓCIO: cartão = paid (consome limite); conta = pendente para revisão
        const isCreditCard = recurring.account.type === AccountType.CREDIT;
        const result = await executeRecurringTransaction(
          recurring.id,
          recurring.householdId,
          { date: today, paid: isCreditCard },
          { deferCardLimitRecalculation: true }
        );
        if (isCreditCard) cardsToRecalculate.add(recurring.account.id);

        const nextRunAt = result.nextRunAt;
        if (recurring.endDate && nextRunAt > new Date(recurring.endDate)) {
          await prisma.recurringTransaction.update({ where: { id: recurring.id }, data: { isActive: false } });
        }

        summary.processed++;
        console.log(
          `[CronJob] ✅ Processed recurring ${recurring.id} (${recurring.description || 'N/A'}) - ` +
            `Account: ${recurring.account.name} (${recurring.account.type}) - ` +
            `Date: ${day} - Paid: ${isCreditCard} - Next: ${nextRunAt.toISOString().split('T')[0]}`
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        summary.errors.push({ recurringId: recurring.id, error: message });
        console.error(`[CronJob] ❌ Error processing recurring ${recurring.id}:`, message);
      }
    }

    // Once per touched card instead of once per recurrence
    for (const cardId of cardsToRecalculate) {
      try {
        await recalculateCreditCardLimit(prisma, cardId);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        console.error(`[CronJob] ❌ Error recalculating card limit ${cardId}:`, message);
      }
    }

    if (batch.length < batchSize) break;
  }

  if (summary.due === 0) {
    console.log(`[CronJob] No recurring transactions due on ${day}`);
  } else {
    console.log(`[CronJob] Processing finished. Due: ${summary.due}, Processed: ${summary.processed}, Skipped: ${summary.skipped}`);
  }
  if (summary.errors.length > 0) {
    console.error('[CronJob] Errors:', summary.errors);
  }
  return summary;
}
