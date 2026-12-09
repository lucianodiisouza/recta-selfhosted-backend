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

test('PATCH /accounts/:id availableLimit stores a limit adjustment that only moves the available limit (fdbk #108)', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('limit-adjustment');
  const app = await buildApp();
  try {
    const token = signJwt(
      { sub: f.user.firebaseUid, email: f.user.email, email_verified: true },
      process.env.AUTH_JWT_SECRET as string,
      600
    );
    const headers = { authorization: `Bearer ${token}` };
    const householdId = f.household.id;

    const createAccount = async (payload: Record<string, unknown>) => {
      const res = await app.inject({ method: 'POST', url: '/accounts', headers, payload: { householdId, ...payload } });
      assert.equal(res.statusCode, 201, res.body);
      return res.json().data as { id: string; limitAdjustment: number };
    };
    const patch = (id: string, payload: Record<string, unknown>) =>
      app.inject({ method: 'PATCH', url: `/accounts/${id}`, headers, payload });
    const read = async (id: string) => {
      const res = await app.inject({ method: 'GET', url: `/accounts/${id}`, headers });
      assert.equal(res.statusCode, 200, res.body);
      const a = res.json().data;
      return {
        raw: a,
        balance: Number(a.balance),
        totalBalance: Number(a.totalBalance),
        creditLimit: Number(a.creditLimit),
        availableLimit: Number(a.availableLimit),
        limitAdjustment: a.limitAdjustment as number,
      };
    };

    const checking = await createAccount({ name: 'Checking', type: 'CHECKING', balance: 10_000 });
    const card = await createAccount({ name: 'Card', type: 'CREDIT', balance: 1000, creditLimit: 5000, closingDay: 7, dueDay: 15 });
    assert.equal(card.limitAdjustment, 0, 'new accounts start without adjustment');

    const txCount = () => prisma.transaction.count({ where: { householdId } });
    const txBefore = await txCount();

    // Positive adjustment: the bank shows less available than Recta (purchases from before Recta).
    let res = await patch(card.id, { availableLimit: 3000 });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().data.limitAdjustment, 1000);
    assert.equal(Number(res.json().data.availableLimit), 3000);
    let c = await read(card.id);
    assert.equal(c.availableLimit, 3000);
    assert.equal(c.limitAdjustment, 1000);
    // Debt, balances and transactions are untouched.
    assert.equal(c.balance, 1000);
    assert.equal(c.totalBalance, 1000);
    assert.equal(await txCount(), txBefore, 'no transaction is created');

    // A (paid) purchase after the adjustment consumes the available limit as usual.
    res = await app.inject({
      method: 'POST',
      url: '/transactions',
      headers,
      payload: { householdId, accountId: card.id, type: 'EXPENSE', categoryName: 'FOOD', amount: 200, date: '2026-10-10', paid: true },
    });
    assert.equal(res.statusCode, 201, res.body);
    c = await read(card.id);
    assert.equal(c.availableLimit, 2800);
    assert.equal(c.limitAdjustment, 1000, 'the adjustment is fixed until edited again');

    // Paying the invoice gives the limit back as usual.
    const before = c.availableLimit;
    res = await app.inject({
      method: 'POST',
      url: `/transactions/credit-cards/${card.id}/pay-invoice`,
      headers,
      payload: { householdId, sourceAccountId: checking.id, amount: 500, month: '2026-10' },
    });
    assert.ok(res.statusCode === 200 || res.statusCode === 201, res.body);
    c = await read(card.id);
    assert.equal(c.availableLimit, before + 500);
    assert.equal(c.limitAdjustment, 1000);
    const debtNow = 5000 - c.availableLimit - 1000; // limit - available - adjustment

    // Changing only the limit keeps the adjustment: the available limit follows the new limit.
    res = await patch(card.id, { creditLimit: 6000 });
    assert.equal(res.statusCode, 200, res.body);
    c = await read(card.id);
    assert.equal(c.creditLimit, 6000);
    assert.equal(c.limitAdjustment, 1000);
    assert.equal(c.availableLimit, 6000 - debtNow - 1000);

    // Negative adjustment: Recta has more debt than the bank. Sending it again recalculates from scratch.
    res = await patch(card.id, { availableLimit: 5900 });
    assert.equal(res.statusCode, 200, res.body);
    c = await read(card.id);
    assert.equal(c.availableLimit, 5900);
    assert.equal(c.limitAdjustment, 6000 - debtNow - 5900);
    assert.ok(c.limitAdjustment < 0, `negative adjustment ${c.limitAdjustment}`);

    // Same PATCH changes the limit first, then the requested available limit.
    res = await patch(card.id, { creditLimit: 4000, availableLimit: 3900.5 });
    assert.equal(res.statusCode, 200, res.body);
    c = await read(card.id);
    assert.equal(c.creditLimit, 4000);
    assert.equal(c.availableLimit, 3900.5);
    assert.equal(c.limitAdjustment, Math.round((4000 - debtNow - 3900.5) * 100) / 100);

    // Zero is a valid available limit.
    res = await patch(card.id, { availableLimit: 0 });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((await read(card.id)).availableLimit, 0);
    res = await patch(card.id, { availableLimit: 3900.5 });
    assert.equal(res.statusCode, 200, res.body);

    // Larger than the limit: 400, and nothing in the same PATCH is saved.
    const snapshot = await read(card.id);
    res = await patch(card.id, { availableLimit: 4000.01 });
    assert.equal(res.statusCode, 400, res.body);
    res = await patch(card.id, { creditLimit: 3000, availableLimit: 3500, name: 'Renamed' });
    assert.equal(res.statusCode, 400, res.body);
    c = await read(card.id);
    assert.equal(c.raw.name, 'Card');
    assert.equal(c.creditLimit, snapshot.creditLimit);
    assert.equal(c.availableLimit, snapshot.availableLimit);
    assert.equal(c.limitAdjustment, snapshot.limitAdjustment);

    // Negative: 400.
    res = await patch(card.id, { availableLimit: -1 });
    assert.equal(res.statusCode, 400, res.body);

    // Not a credit card: 400.
    res = await patch(checking.id, { availableLimit: 100 });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal((await read(checking.id)).limitAdjustment, 0);

    // Account lists carry limitAdjustment as a number.
    res = await app.inject({ method: 'GET', url: `/accounts?householdId=${householdId}`, headers });
    assert.equal(res.statusCode, 200, res.body);
    const listed = res.json().data.accounts.find((a: { id: string }) => a.id === card.id);
    assert.equal(typeof listed.limitAdjustment, 'number');
    assert.equal(listed.limitAdjustment, snapshot.limitAdjustment);
  } finally {
    await app.close();
    await f.cleanup();
  }
});
