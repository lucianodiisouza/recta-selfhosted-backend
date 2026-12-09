import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFinanceFixture, testPrisma } from '../../test-support/db.js';
import { creditCardAvailableLimit } from './balance-math.js';

const { recalculateCreditCardLimit } = await import('./balance.service.js');

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

/** The previous implementation: load every unpaid purchase and sum in JS. */
async function legacyAvailableLimit(cardId: string): Promise<number> {
  const prisma = await testPrisma();
  const card = await prisma.account.findUniqueOrThrow({ where: { id: cardId } });
  const unpaid = await prisma.transaction.findMany({
    where: {
      accountId: cardId,
      householdId: card.householdId,
      paid: false,
      type: { in: ['INCOME', 'EXPENSE'] },
      attachmentUrl: null,
    },
    select: { type: true, amount: true },
  });
  return creditCardAvailableLimit({
    balance: card.balance.toNumber(),
    totalLimit: card.totalLimit?.toNumber(),
    creditLimit: card.creditLimit?.toNumber(),
    unpaid: unpaid.map((t) => ({ type: t.type, amount: t.amount.toNumber() })),
  });
}

test('card available limit from grouped sums matches the row-by-row sum', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFinanceFixture('limit');
  try {
    for (const card of [f.card, f.freshCard, f.emptyCard]) {
      const expected = await legacyAvailableLimit(card.id);
      await recalculateCreditCardLimit(prisma, card.id);
      const stored = await prisma.account.findUniqueOrThrow({ where: { id: card.id } });
      // Stored as DECIMAL(15,2): compare what clients read.
      assert.equal(stored.availableLimit?.toFixed(2), expected.toFixed(2), card.name);
    }
    // The main card has pending purchases and refunds: a non-trivial value, not a clamp.
    const main = await legacyAvailableLimit(f.card.id);
    assert.ok(main > 0 && main < 3500, `main card limit ${main}`);
    // A card whose pending purchases exceed the limit bottoms out at zero, like before.
    await prisma.transaction.create({
      data: { householdId: f.householdId, accountId: f.emptyCard.id, type: 'EXPENSE', amount: 10_000, date: new Date(), paid: false },
    });
    await recalculateCreditCardLimit(prisma, f.emptyCard.id);
    const capped = await prisma.account.findUniqueOrThrow({ where: { id: f.emptyCard.id } });
    assert.equal(capped.availableLimit?.toFixed(2), '0.00');
    assert.equal((await legacyAvailableLimit(f.emptyCard.id)).toFixed(2), '0.00');
  } finally {
    await f.cleanup();
  }
});
