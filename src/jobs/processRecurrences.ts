/**
 * REGRA DE NEGÓCIO CRÍTICA:
 * Este script é executado EXCLUSIVAMENTE pelo Cron Job nativo do Railway.
 * NÃO inicia servidor HTTP - apenas processa recorrências e encerra.
 * 
 * Fluxo:
 * 1. Busca recorrências ativas com nextRunAt <= hoje (usando índice otimizado)
 * 2. Para cada recorrência:
 *    - Garante idempotência (não cria duplicações)
 *    - Cria UMA transação correspondente ao período atual
 *    - Se cartão: cria confirmada (paid: true) e consome limite
 *    - Se conta: cria pendente (paid: false) para revisão
 *    - Atualiza lastRunDate e nextRunAt
 *    - Se nextRunAt > endDate: marca como inativa
 * 3. Loga recurrence_id + data processada
 * 4. Remove notificações expiradas não lidas e códigos/tokens OAuth vencidos
 * 5. Encerra processo
 *
 * A lógica fica em recurrence-processing.ts (testável; em lotes).
 */

// Load environment variables from .env file
import 'dotenv/config';

// Import env to validate environment variables (required for prisma)
// This will validate DATABASE_URL and other required variables
import '../shared/config/env.js';

import { prisma } from '../shared/db/prisma.js';
import { processDueRecurringTransactions } from './recurrence-processing.js';
import { cleanupExpiredNotifications } from '../modules/notifications/notifications.service.js';
import { cleanupExpiredOAuthRecords } from '../modules/oauth/oauth-cleanup.js';

/**
 * Main entry point for Railway Cron Job
 * This script should be executed directly: node dist/jobs/processRecurrences.js
 */
async function main() {
  try {
    console.log('[CronJob] Connecting to database...');
    // Database connection is handled by prisma client
    
    await processDueRecurringTransactions();

    // Daily housekeeping: drop expired, unread notifications (e.g. stale invites). A failure here
    // must not fail the run: the recurrences above are what matters.
    try {
      const { count } = await cleanupExpiredNotifications();
      console.log(`[CronJob] Removed ${count} expired notification(s)`);
    } catch (error) {
      console.error('[CronJob] ⚠️  Expired notification cleanup failed:', error instanceof Error ? error.message : error);
    }

    // Remote MCP OAuth: drop expired codes and tokens expired/revoked over 30 days ago. Isolated
    // like the cleanup above.
    try {
      const { codes, tokens } = await cleanupExpiredOAuthRecords();
      console.log(`[CronJob] Removed ${codes} OAuth code(s) and ${tokens} OAuth token(s)`);
    } catch (error) {
      console.error('[CronJob] ⚠️  OAuth cleanup failed:', error instanceof Error ? error.message : error);
    }

    console.log('[CronJob] ✅ Processing completed successfully');
  } catch (error) {
    console.error('[CronJob] ❌ Fatal error:', error);
    process.exit(1);
  } finally {
    // Close database connection
    await prisma.$disconnect();
    console.log('[CronJob] Database connection closed');
    process.exit(0);
  }
}

// Execute if run directly (check if this is the main module)
// In ES modules, import.meta.url contains the file URL
// We check if this file is being executed directly (not imported)
const isMainModule = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));
if (isMainModule || process.argv[1]?.includes('processRecurrences')) {
  main();
}

// Export main function to be called when imported (for Railway cron service)
export { main as runCronJob };

