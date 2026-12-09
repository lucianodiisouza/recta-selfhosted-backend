#!/usr/bin/env tsx
/**
 * Check (and optionally repair) the stored balance invariants:
 *
 * 1. Every account: total_balance = available_balance + allocated_balance.
 * 2. Every credit card: available_limit = limit - debt - limit_adjustment, where debt is the positive card
 *    balance plus pending (unpaid) purchases minus pending credits (same formula as
 *    recalculateCreditCardLimit, see balance-math.ts). Cards with a null available_limit (created
 *    before createAccount stored it, or never touched by a write since) are backfilled too.
 *
 * Why (1) exists: until the fix in `balance.service.ts`, `applyTransfer` moved
 * `available_balance` on both sides of a transfer while freezing `total_balance`. Every
 * transfer therefore drifted the two apart — an account that received R$ 1.000 reported
 * "available 1.000 / total 0", and every screen that reads `total_balance` (carteira, lista
 * de contas, saldo total) showed the account as empty.
 *
 * `available_balance` and `allocated_balance` are the fields the transfer/allocation paths
 * actually maintain, so the repair rewrites `total_balance` from them. The legacy `balance`
 * column is left untouched: it is the credit-card debt source and has its own rules.
 *
 * Modes:
 *   (default)  Dry-run: prints what it would change, never writes, exit code 0.
 *   --check    Read-only check for monitoring/CI: prints drift, never writes, exits 1 when
 *              any account is off (0 when everything is consistent).
 *   --apply    Writes the repairs.
 *
 * Usage:
 *   npm run script:repair-balances                 # dry-run
 *   npm run script:repair-balances -- --check      # read-only, non-zero exit on drift
 *   npm run script:repair-balances -- --apply      # write
 *
 * Point DATABASE_URL at the database to inspect. --check only runs SELECTs.
 */

import 'dotenv/config';
import { Prisma } from '../generated/prisma/client.js';
import { prisma } from '../shared/db/prisma.js';
import { balanceInvariantDrift, creditCardAvailableLimit } from '../shared/services/balance-math.js';

/** Tolerância de centavo: `Decimal` → número pode sobrar fração irrelevante. */
const TOLERANCE = 0.01;

async function main() {
  const apply = process.argv.includes('--apply');
  const check = process.argv.includes('--check');
  if (apply && check) {
    throw new Error('--apply and --check are mutually exclusive');
  }

  const accounts = await prisma.account.findMany({
    select: {
      id: true,
      name: true,
      type: true,
      householdId: true,
      balance: true,
      totalBalance: true,
      availableBalance: true,
      allocatedBalance: true,
      creditLimit: true,
      totalLimit: true,
      availableLimit: true,
      limitAdjustment: true,
    },
  });

  // 1. total = available + allocated
  const brokenTotals = accounts
    .map(a => {
      const total = a.totalBalance.toNumber();
      const drift = balanceInvariantDrift({
        totalBalance: total,
        availableBalance: a.availableBalance.toNumber(),
        allocatedBalance: a.allocatedBalance.toNumber(),
      });
      return { ...a, total, expected: total + drift, drift };
    })
    .filter(a => Math.abs(a.drift) > TOLERANCE);

  // 2. card available limit = limit - debt
  const cards = accounts.filter(a => a.type === 'CREDIT');
  const unpaidByCard = new Map<string, Array<{ type: string; amount: number }>>();
  if (cards.length > 0) {
    // Same rows as creditCardUnpaidByType: only the card's own household counts
    const householdByCard = new Map(cards.map(c => [c.id, c.householdId]));
    const unpaid = await prisma.transaction.groupBy({
      by: ['accountId', 'householdId', 'type'],
      where: {
        accountId: { in: cards.map(c => c.id) },
        paid: false,
        type: { in: ['INCOME', 'EXPENSE'] },
        attachmentUrl: null,
      },
      _sum: { amount: true },
    });
    for (const row of unpaid) {
      if (!row.accountId || householdByCard.get(row.accountId) !== row.householdId) continue;
      const list = unpaidByCard.get(row.accountId) ?? [];
      list.push({ type: row.type, amount: row._sum.amount?.toNumber() ?? 0 });
      unpaidByCard.set(row.accountId, list);
    }
  }

  const brokenLimits = cards
    .map(c => {
      const stored = c.availableLimit?.toNumber() ?? null;
      const expected = creditCardAvailableLimit({
        balance: c.balance.toNumber(),
        totalLimit: c.totalLimit?.toNumber(),
        creditLimit: c.creditLimit?.toNumber(),
        unpaid: unpaidByCard.get(c.id) ?? [],
        limitAdjustment: c.limitAdjustment.toNumber(),
      });
      return { ...c, stored, expected };
    })
    // A null limit was never computed (cards created before createAccount stored it): always backfill
    .filter(c => c.stored === null || Math.abs(c.stored - c.expected) > TOLERANCE);

  if (brokenTotals.length === 0 && brokenLimits.length === 0) {
    console.log(
      `✅ ${accounts.length} contas verificadas (${cards.length} cartões), nenhuma fora do invariante.`
    );
    return;
  }

  if (brokenTotals.length > 0) {
    console.log(`📊 ${brokenTotals.length} de ${accounts.length} contas com total ≠ disponível + reservado:`);
    for (const a of brokenTotals) {
      console.log(
        `  - ${a.name} (${a.type}, ${a.id}): total ${a.total} → ${a.expected} ` +
        `(disponível ${a.availableBalance.toNumber()} + reservado ${a.allocatedBalance.toNumber()})`
      );
    }
  }

  if (brokenLimits.length > 0) {
    console.log(`📊 ${brokenLimits.length} de ${cards.length} cartões com limite disponível ≠ limite - dívida - ajuste:`);
    for (const c of brokenLimits) {
      console.log(`  - ${c.name} (${c.id}): limite disponível ${c.stored ?? 'null'} → ${c.expected}`);
    }
  }

  if (check) {
    console.log('\n❌ Check: divergência encontrada (nada foi gravado).');
    process.exitCode = 1;
    return;
  }

  if (!apply) {
    console.log('\nℹ️  Dry-run. Rode de novo com --apply para gravar.');
    return;
  }

  for (const a of brokenTotals) {
    await prisma.account.update({
      where: { id: a.id },
      data: { totalBalance: new Prisma.Decimal(a.expected) },
    });
  }
  for (const c of brokenLimits) {
    await prisma.account.update({
      where: { id: c.id },
      data: { availableLimit: new Prisma.Decimal(c.expected) },
    });
  }
  console.log(`\n✅ ${brokenTotals.length} contas e ${brokenLimits.length} cartões corrigidos.`);
}

main()
  .catch(error => {
    console.error('❌ Falha ao verificar/reparar saldos:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
