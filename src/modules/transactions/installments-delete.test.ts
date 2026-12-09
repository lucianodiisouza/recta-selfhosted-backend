import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFixtureHousehold, testPrisma } from '../../test-support/db.js';

// Local auth mode: the test signs its own token (no Firebase involved).
process.env.AUTH_MODE = 'local';
process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-for-hs256-signing';

const { deleteInstallmentsQuerySchema } = await import('./transactions.schema.js');
const { installmentGroupWhere } = await import('./transactions.service.js');

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

// --- fdbk #234: one request deletes an installment purchase (no database) ---

test('delete installments scope defaults to all and only accepts all|subsequent', () => {
  assert.equal(deleteInstallmentsQuerySchema.parse({}).scope, 'all');
  assert.equal(deleteInstallmentsQuerySchema.parse({ scope: 'subsequent' }).scope, 'subsequent');
  assert.equal(deleteInstallmentsQuerySchema.safeParse({ scope: 'one' }).success, false);
});

test('installment group is scoped to the anchor household and account', () => {
  const anchor = { householdId: 'h1', accountId: 'card', installmentId: '1730000000000', installmentNumber: 5 };
  assert.deepEqual(installmentGroupWhere(anchor, 'all'), {
    householdId: 'h1',
    accountId: 'card',
    installmentId: '1730000000000',
  });
  assert.deepEqual(installmentGroupWhere(anchor, 'subsequent'), {
    householdId: 'h1',
    accountId: 'card',
    installmentId: '1730000000000',
    installmentNumber: { gte: 5 },
  });
  // No number on the anchor: "subsequent" cannot be ordered, so it takes the whole purchase
  assert.deepEqual(installmentGroupWhere({ ...anchor, installmentNumber: null }, 'subsequent'), {
    householdId: 'h1',
    accountId: 'card',
    installmentId: '1730000000000',
  });
});

// --- routes (database) ---

test('a 33x card purchase is deleted in one request and the card limit comes back', dbTest, async () => {
  const { buildApp } = await import('../../app.js');
  const { signJwt } = await import('../../shared/auth/local-auth.js');
  const f = await createFixtureHousehold('installments-delete');
  const other = await createFixtureHousehold('installments-delete-other');
  const app = await buildApp();
  try {
    const sign = (u: { firebaseUid: string; email: string }) =>
      signJwt({ sub: u.firebaseUid, email: u.email, email_verified: true }, process.env.AUTH_JWT_SECRET as string, 600);
    const headers = { authorization: `Bearer ${sign(f.user)}` };
    const householdId = f.household.id;

    let res = await app.inject({
      method: 'POST',
      url: '/accounts',
      headers,
      payload: { householdId, name: 'Card', type: 'CREDIT', balance: 0, creditLimit: 10000, closingDay: 7, dueDay: 15 },
    });
    assert.equal(res.statusCode, 201, res.body);
    const cardId = res.json().data.id as string;
    const availableLimit = async () => {
      const r = await app.inject({ method: 'GET', url: `/accounts/${cardId}`, headers });
      assert.equal(r.statusCode, 200, r.body);
      return Number(r.json().data.availableLimit);
    };

    // Same shape the web creates (timestamp installmentId), one row per month
    const plan = (installmentId: string, count: number, amount: number) =>
      Array.from({ length: count }, (_, i) => {
        const d = new Date(Date.UTC(2026, 9 + i, 10));
        return {
          accountId: cardId,
          categoryName: 'ONLINE_SHOPPING',
          amount,
          description: `Compra (${i + 1}/${count})`,
          date: d.toISOString().slice(0, 10),
          paid: i === 0,
          installmentId,
          installmentNumber: i + 1,
          totalInstallments: count,
        };
      });
    res = await app.inject({ method: 'POST', url: '/transactions/batch', headers, payload: { householdId, transactions: plan('1730000000000', 33, 30) } });
    assert.equal(res.statusCode, 201, res.body);
    res = await app.inject({ method: 'POST', url: '/transactions/batch', headers, payload: { householdId, transactions: plan('1730000000001', 4, 50) } });
    assert.equal(res.statusCode, 201, res.body);
    res = await app.inject({
      method: 'POST',
      url: '/transactions',
      headers,
      payload: { householdId, accountId: cardId, type: 'EXPENSE', categoryName: 'FOOD', amount: 20, date: '2026-10-11' },
    });
    assert.equal(res.statusCode, 201, res.body);
    const plainId = res.json().data.id as string;
    assert.equal(await availableLimit(), 10000 - 33 * 30 - 4 * 50 - 20);

    const prisma = await testPrisma();
    const rowsOf = (installmentId: string) =>
      prisma.transaction.findMany({ where: { householdId, installmentId }, orderBy: { installmentNumber: 'asc' } });
    const big = await rowsOf('1730000000000');
    assert.equal(big.length, 33);

    // Not an installment: 400, nothing deleted
    res = await app.inject({ method: 'DELETE', url: `/transactions/${plainId}/installments`, headers });
    assert.equal(res.statusCode, 400, res.body);

    // Someone from another household cannot delete it
    res = await app.inject({
      method: 'DELETE',
      url: `/transactions/${big[10]!.id}/installments`,
      headers: { authorization: `Bearer ${sign(other.user)}` },
    });
    assert.ok(res.statusCode === 403 || res.statusCode === 404, res.body);
    assert.equal((await rowsOf('1730000000000')).length, 33);

    // Anchored on any installment, "all" removes the whole purchase in one request
    res = await app.inject({ method: 'DELETE', url: `/transactions/${big[10]!.id}/installments?scope=all`, headers });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { success: true, data: { count: 33 } });
    assert.equal((await rowsOf('1730000000000')).length, 0);
    assert.equal(await availableLimit(), 10000 - 4 * 50 - 20);

    // "subsequent" keeps the installments before the anchor
    const small = await rowsOf('1730000000001');
    res = await app.inject({ method: 'DELETE', url: `/transactions/${small[2]!.id}/installments?scope=subsequent`, headers });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().data.count, 2);
    assert.deepEqual((await rowsOf('1730000000001')).map((t) => t.installmentNumber), [1, 2]);
    assert.equal(await availableLimit(), 10000 - 2 * 50 - 20);

    // The unrelated purchase is untouched
    assert.ok(await prisma.transaction.findUnique({ where: { id: plainId } }));
  } finally {
    await app.close();
    await f.cleanup();
    await other.cleanup();
  }
});
