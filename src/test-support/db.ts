/**
 * Opt-in database for integration tests.
 *
 * Tests that need Postgres import this module and skip themselves unless TEST_DATABASE_URL points
 * at a disposable, migrated database (e.g. a local container after `prisma migrate deploy`).
 * `npm test` without it still passes: those tests are reported as skipped.
 *
 *   TEST_DATABASE_URL=postgresql://postgres:test@localhost:55432/recta_test npm test
 */
import type { Prisma } from '../generated/prisma/client.js';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

// Quiet prisma query logging (it is on in development).
process.env.NODE_ENV = 'test';

if (TEST_DATABASE_URL) {
  // The app's prisma client reads DATABASE_URL at import time: point it at the test database.
  process.env.DATABASE_URL = TEST_DATABASE_URL;
} else {
  process.env.DATABASE_URL ??= 'postgresql://user:pass@localhost:5432/test';
}

/** `{ skip }` option for node:test: skips when no test database is configured. */
export const dbTest = { skip: TEST_DATABASE_URL ? false : 'TEST_DATABASE_URL not set' };

/** Lazily loads the app's prisma client (only when a test database is configured). */
export async function testPrisma() {
  const { prisma } = await import('../shared/db/prisma.js');
  return prisma;
}

/** A household with one owner user, removed (cascade) by the returned cleanup. */
export async function createFixtureHousehold(label: string) {
  const prisma = await testPrisma();
  const suffix = `${label}-${Math.random().toString(36).slice(2, 10)}`;
  const user = await prisma.user.create({
    data: { firebaseUid: `test-${suffix}`, email: `${suffix}@test.local` },
  });
  const household = await prisma.household.create({
    data: { name: `Test ${suffix}`, members: { create: { userId: user.id, role: 'OWNER' } } },
  });
  return {
    user,
    household,
    async cleanup() {
      await prisma.household.delete({ where: { id: household.id } }).catch(() => undefined);
      await prisma.user.delete({ where: { id: user.id } }).catch(() => undefined);
    },
  };
}

/** Deterministic pseudo-random numbers (mulberry32) so fixtures are reproducible. */
export function seededRandom(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A household with a checking account and three credit cards, loaded with months of card
 * purchases/refunds (paid and unpaid, some without category), invoice payments carrying the
 * `invoice_pay:<cardId>:<year>-<zeroBasedMonth>` marker, transfers and plain bank transactions.
 * Amounts use awkward cents (0.1, 0.2, 19.99...) to exercise rounding.
 *
 * - card: closingDay 7, history from 2026-03 to 2026-09
 * - freshCard: no closing day, transactions only in 2026-09 (no history before it)
 * - emptyCard: no transactions at all, but a positive opening debt
 */
export async function createFinanceFixture(label: string, seed = 42) {
  const prisma = await testPrisma();
  const base = await createFixtureHousehold(label);
  const householdId = base.household.id;
  const rnd = seededRandom(seed);
  const cents = () => Math.round((rnd() * 400 + 0.1) * 100) / 100;
  const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];

  const checking = await prisma.account.create({
    data: { householdId, name: 'Checking', type: 'CHECKING', balance: 5000, totalBalance: 5000, availableBalance: 5000 },
  });
  const card = await prisma.account.create({
    data: {
      householdId, name: 'Card', type: 'CREDIT', balance: 812.37, totalBalance: 812.37, availableBalance: 812.37,
      creditLimit: 3000, totalLimit: 3500, closingDay: 7, dueDay: 15,
    },
  });
  const freshCard = await prisma.account.create({
    data: { householdId, name: 'Fresh card', type: 'CREDIT', balance: 150.1, totalBalance: 150.1, availableBalance: 150.1, creditLimit: 1000 },
  });
  const emptyCard = await prisma.account.create({
    data: { householdId, name: 'Empty card', type: 'CREDIT', balance: 99.9, totalBalance: 99.9, availableBalance: 99.9, creditLimit: 500 },
  });

  const categories = ['FOOD', 'TRANSPORT', 'HOUSING', 'SALARY', 'OTHER_EXPENSES', 'OTHER_INCOME', null];
  const rows: Prisma.TransactionCreateManyInput[] = [];
  const day = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));

  for (let m = 3; m <= 9; m++) {
    for (let i = 0; i < 25; i++) {
      const d = 1 + Math.floor(rnd() * 28);
      const type = rnd() < 0.85 ? 'EXPENSE' : 'INCOME';
      rows.push({
        householdId, accountId: card.id, type, categoryName: pick(categories), amount: pick([0.1, 0.2, 0.3, 19.99, cents()]),
        date: day(2026, m, d), paid: rnd() < 0.5, description: `card ${m}/${i}`,
      });
    }
    for (let i = 0; i < 8; i++) {
      const type = rnd() < 0.5 ? 'EXPENSE' : 'INCOME';
      rows.push({
        householdId, accountId: checking.id, type, categoryName: pick(categories), amount: cents(),
        date: day(2026, m, 1 + Math.floor(rnd() * 28)), paid: rnd() < 0.8, description: `bank ${m}/${i}`,
      });
    }
    // Invoice payment for this month (marker month is zero-based), dated inside the invoice period.
    rows.push({
      householdId, accountId: checking.id, type: 'EXPENSE', categoryName: 'OTHER_EXPENSES', amount: cents(),
      date: day(2026, m, 3), paid: true, attachmentUrl: `invoice_pay:${card.id}:2026-${m - 1}`,
    });
    rows.push({
      householdId, type: 'TRANSFER', fromAccountId: checking.id, toAccountId: card.id, amount: cents(),
      date: day(2026, m, 10), paid: true,
    });
  }
  for (let i = 0; i < 6; i++) {
    rows.push({
      householdId, accountId: freshCard.id, type: i === 2 ? 'INCOME' : 'EXPENSE', categoryName: pick(categories),
      amount: pick([0.1, 0.2, cents()]), date: day(2026, 9, 2 + i * 3), paid: i % 2 === 0,
    });
  }
  rows.push({
    householdId, accountId: checking.id, type: 'EXPENSE', categoryName: 'OTHER_EXPENSES', amount: 20.2,
    date: day(2026, 9, 20), paid: true, attachmentUrl: `invoice_pay:${freshCard.id}:2026-8`,
  });

  await prisma.transaction.createMany({ data: rows });

  return { ...base, householdId, checking, card, freshCard, emptyCard };
}
