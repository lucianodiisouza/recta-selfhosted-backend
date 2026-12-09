import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFixtureHousehold, testPrisma } from '../../test-support/db.js';

// Local auth mode: the test signs its own token (no Firebase involved).
process.env.AUTH_MODE = 'local';
process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-for-hs256-signing';

const { buildApp } = await import('../../app.js');
const { signJwt } = await import('../../shared/auth/local-auth.js');

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

test('unpaid card purchases update the stored available limit on every write', dbTest, async () => {
  const f = await createFixtureHousehold('unpaid-card-limit');
  const app = await buildApp();
  try {
    const token = signJwt(
      { sub: f.user.firebaseUid, email: f.user.email, email_verified: true },
      process.env.AUTH_JWT_SECRET as string,
      600
    );
    const headers = { authorization: `Bearer ${token}` };
    const householdId = f.household.id;

    const createCard = async (name: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/accounts',
        headers,
        payload: { householdId, name, type: 'CREDIT', balance: 0, creditLimit: 5000, closingDay: 7, dueDay: 15 },
      });
      assert.equal(res.statusCode, 201, res.body);
      return res.json().data as { id: string };
    };
    // The stored column, not a value recomputed on read
    const availableLimit = async (id: string) => {
      const res = await app.inject({ method: 'GET', url: `/accounts/${id}`, headers });
      assert.equal(res.statusCode, 200, res.body);
      const value = res.json().data.availableLimit;
      return value === null ? null : Number(value);
    };
    const purchase = (accountId: string, amount: number) => ({
      accountId,
      type: 'EXPENSE',
      categoryName: 'FOOD',
      amount,
      date: '2026-10-10',
      paid: false,
    });

    const card = await createCard('Card');
    const otherCard = await createCard('Other card');
    // Account creation stores the limit too, minus any initial debt
    assert.equal(await availableLimit(card.id), 5000);
    const debtCard = await app.inject({
      method: 'POST',
      url: '/accounts',
      headers,
      payload: { householdId, name: 'Card with debt', type: 'CREDIT', balance: 1200, creditLimit: 5000, closingDay: 7, dueDay: 15 },
    });
    assert.equal(debtCard.statusCode, 201, debtCard.body);
    assert.equal(Number(debtCard.json().data.availableLimit), 3800);
    assert.equal(await availableLimit(debtCard.json().data.id), 3800);

    // Create: the unpaid purchase consumes the limit right away
    let res = await app.inject({ method: 'POST', url: '/transactions', headers, payload: { householdId, ...purchase(card.id, 300) } });
    assert.equal(res.statusCode, 201, res.body);
    const purchaseId = res.json().data.id as string;
    assert.equal(await availableLimit(card.id), 4700);

    // Update amount
    res = await app.inject({ method: 'PATCH', url: `/transactions/${purchaseId}`, headers, payload: { amount: 450 } });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(await availableLimit(card.id), 4550);

    // Move to another card: both limits change
    res = await app.inject({ method: 'PATCH', url: `/transactions/${purchaseId}`, headers, payload: { accountId: otherCard.id } });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(await availableLimit(card.id), 5000);
    assert.equal(await availableLimit(otherCard.id), 4550);

    // Back to the first card, then delete: the limit is restored
    res = await app.inject({ method: 'PATCH', url: `/transactions/${purchaseId}`, headers, payload: { accountId: card.id } });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(await availableLimit(card.id), 4550);
    assert.equal(await availableLimit(otherCard.id), 5000);
    res = await app.inject({ method: 'DELETE', url: `/transactions/${purchaseId}`, headers });
    assert.ok(res.statusCode < 300, res.body);
    assert.equal(await availableLimit(card.id), 5000);

    // Batch create: unpaid installments on two cards
    res = await app.inject({
      method: 'POST',
      url: '/transactions/batch',
      headers,
      payload: {
        householdId,
        transactions: [
          { ...purchase(card.id, 100), installmentId: 'inst-1', installmentNumber: 1, totalInstallments: 3 },
          { ...purchase(card.id, 100), installmentId: 'inst-1', installmentNumber: 2, totalInstallments: 3, date: '2026-11-10' },
          { ...purchase(card.id, 100), installmentId: 'inst-1', installmentNumber: 3, totalInstallments: 3, date: '2026-12-10' },
          purchase(otherCard.id, 250),
        ],
      },
    });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(await availableLimit(card.id), 4700);
    assert.equal(await availableLimit(otherCard.id), 4750);

    // Batch delete restores both
    const prisma = await testPrisma();
    const ids = (await prisma.transaction.findMany({ where: { householdId }, select: { id: true } })).map((t) => t.id);
    res = await app.inject({ method: 'DELETE', url: '/transactions/batch', headers, payload: { householdId, transactionIds: ids } });
    assert.ok(res.statusCode < 300, res.body);
    assert.equal(await availableLimit(card.id), 5000);
    assert.equal(await availableLimit(otherCard.id), 5000);
  } finally {
    await app.close();
  }
});
