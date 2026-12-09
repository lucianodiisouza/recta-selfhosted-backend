import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFixtureHousehold, testPrisma } from '../../test-support/db.js';

const { getFinancialHealth, getMonthPlan, applyPlan, setPlanExclusion, previewImport, importClientId, getRecategorizeSuggestions } = await import('./insights.service.js');

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

const day = (s: string) => new Date(`${s}T00:00:00Z`);

test('health: free to spend counts late bills, the card invoice once, and skips late income', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('health');
  try {
    const householdId = f.household.id;
    const checking = await prisma.account.create({
      data: { householdId, name: 'Conta', type: 'CHECKING', balance: 3000, totalBalance: 3000, availableBalance: 3000 },
    });
    // Idle reserve kept out of the total: never counted.
    await prisma.account.create({
      data: { householdId, name: 'Reserva', type: 'SAVINGS', balance: 50000, totalBalance: 50000, availableBalance: 50000, excludeFromTotal: true },
    });
    const card = await prisma.account.create({
      data: { householdId, name: 'Cartão', type: 'CREDIT', balance: 400, totalBalance: 400, availableBalance: 0, creditLimit: 5000, closingDay: 5, dueDay: 12 },
    });
    await prisma.transaction.createMany({
      data: [
        // Late bill: due today in the projection.
        { householdId, accountId: checking.id, type: 'EXPENSE', categoryName: 'UTILITIES', amount: 500, date: day('2026-11-20'), paid: false, description: 'Luz' },
        // Upcoming bill and income.
        { householdId, accountId: checking.id, type: 'EXPENSE', categoryName: 'HOUSING', amount: 2000, date: day('2026-12-10'), paid: false, description: 'Aluguel' },
        { householdId, accountId: checking.id, type: 'INCOME', categoryName: 'SALARY', amount: 5000, date: day('2026-12-15'), paid: false, description: 'Salário' },
        // Late income: listed apart, not counted.
        { householdId, accountId: checking.id, type: 'INCOME', categoryName: 'OTHER_INCOME', amount: 900, date: day('2026-11-01'), paid: false, description: 'Cliente X' },
        // Card purchase in the invoice that closes on Dec 5 and is due Dec 12.
        { householdId, accountId: card.id, type: 'EXPENSE', categoryName: 'RESTAURANT', amount: 400, date: day('2026-11-20'), paid: true, description: 'Jantar' },
      ],
    });

    const h = await getFinancialHealth(householdId, '2026-12-07');
    const p = h.projection;
    assert.equal(h.horizonEnd, '2026-12-31');
    assert.equal(p.startBalance, 3000);
    // 3000 - 500 (late) = 2500; - 2000 rent (Dec 10) = 500; - 400 card (Dec 12) = 100; + 5000.
    assert.equal(p.lowest.balance, 100);
    assert.equal(p.freeToSpend, 100);
    assert.equal(p.endBalance, 5100);
    assert.equal(p.afterNextIncome?.freeToSpend, 5100);
    const cardEvents = p.timeline.flatMap((d) => d.events).filter((e) => e.kind === 'card_invoice');
    assert.equal(cardEvents.length, 1);
    assert.equal(cardEvents[0]!.date, '2026-12-12');
    assert.equal(cardEvents[0]!.amount, -400);
    assert.equal(h.overdueIncome.length, 1);
    assert.ok(h.insights.some((i) => i.kind === 'overdue_bills'));
    assert.ok(!h.insights.some((i) => i.kind === 'negative_balance'));
  } finally {
    await f.cleanup();
  }
});

test('a category out of the plan leaves the suggestion and the alerts; zero removes a budget', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('plan-excluded');
  try {
    const householdId = f.household.id;
    const checking = await prisma.account.create({
      data: { householdId, name: 'Conta', type: 'CHECKING', balance: 1000, totalBalance: 1000, availableBalance: 1000 },
    });
    const rows = [];
    for (const m of ['09', '10', '11']) {
      rows.push(
        { householdId, accountId: checking.id, type: 'INCOME' as const, categoryName: 'SALARY', amount: 10000, date: day(`2026-${m}-05`) },
        { householdId, accountId: checking.id, type: 'EXPENSE' as const, categoryName: 'GROCERIES', amount: 3000, date: day(`2026-${m}-10`) },
        { householdId, accountId: checking.id, type: 'EXPENSE' as const, categoryName: 'OTHER_EXPENSES', amount: 800, date: day(`2026-${m}-12`) },
      );
    }
    // A big one-off this month: an alert while the category is in the plan.
    rows.push({ householdId, accountId: checking.id, type: 'EXPENSE' as const, categoryName: 'OTHER_EXPENSES', amount: 2400, date: day('2026-12-03') });
    await prisma.transaction.createMany({ data: rows });

    const before = await getMonthPlan(householdId, '2026-12', '2026-12-07');
    assert.ok(before.categories.some((c) => c.categoryName === 'OTHER_EXPENSES'));
    const health = await getFinancialHealth(householdId, '2026-12-07');
    assert.ok(health.categoryPace.some((c) => c.categoryName === 'OTHER_EXPENSES'));

    assert.deepEqual(await setPlanExclusion(householdId, 'OTHER_EXPENSES', true), { excludedCategories: ['OTHER_EXPENSES'] });
    const after = await getMonthPlan(householdId, '2026-12', '2026-12-07');
    assert.deepEqual(after.categories.map((c) => c.categoryName), ['GROCERIES']);
    assert.deepEqual(after.excludedCategories, [{ categoryName: 'OTHER_EXPENSES', average: 800 }]);
    assert.equal(after.totals.suggested, 3000);
    const healthAfter = await getFinancialHealth(householdId, '2026-12-07');
    assert.ok(!healthAfter.categoryPace.some((c) => c.categoryName === 'OTHER_EXPENSES'));
    assert.ok(!healthAfter.insights.some((i) => JSON.stringify(i.data).includes('OTHER_EXPENSES')));

    // Back in the plan.
    await setPlanExclusion(householdId, 'OTHER_EXPENSES', false);
    assert.equal((await getMonthPlan(householdId, '2026-12', '2026-12-07')).excludedCategories.length, 0);

    // Zero removes the month's budget instead of keeping the old one.
    await applyPlan(householdId, '2026-12', [{ categoryName: 'GROCERIES', monthlyLimit: 3000 }]);
    await applyPlan(householdId, '2026-12', [{ categoryName: 'GROCERIES', monthlyLimit: 0 }]);
    assert.equal(await prisma.budget.count({ where: { householdId } }), 0);
  } finally {
    await f.cleanup();
  }
});

test('plan, apply and import preview', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('plan');
  try {
    const householdId = f.household.id;
    const checking = await prisma.account.create({
      data: { householdId, name: 'Conta', type: 'CHECKING', balance: 1000, totalBalance: 1000, availableBalance: 1000 },
    });
    const rows = [];
    for (const [m, restaurant] of [['09', 800], ['10', 1000], ['11', 1200]] as const) {
      rows.push(
        { householdId, accountId: checking.id, type: 'INCOME' as const, categoryName: 'SALARY', amount: 10000, date: day(`2026-${m}-05`), description: 'Salário' },
        { householdId, accountId: checking.id, type: 'EXPENSE' as const, categoryName: 'GROCERIES', amount: 3000, date: day(`2026-${m}-10`), description: 'Supermercado BH' },
        { householdId, accountId: checking.id, type: 'EXPENSE' as const, categoryName: 'RESTAURANT', amount: restaurant, date: day(`2026-${m}-12`), description: 'Compra no débito - MASTERCHEFF' },
      );
    }
    // Same merchant, still uncategorised.
    rows.push({ householdId, accountId: checking.id, type: 'EXPENSE' as const, categoryName: 'OTHER_EXPENSES', amount: 80, date: day('2026-12-02'), description: 'MASTERCHEFF 22' });
    await prisma.transaction.createMany({ data: rows });

    const plan = await getMonthPlan(householdId, '2026-12', '2026-12-07');
    assert.deepEqual(plan.historyMonths, ['2026-09', '2026-10', '2026-11']);
    assert.equal(plan.income.planned, 10000);
    const byCat = Object.fromEntries(plan.categories.map((c) => [c.categoryName, c]));
    assert.equal(byCat.GROCERIES!.suggested, 3000);
    assert.equal(byCat.RESTAURANT!.suggested, 900);

    await applyPlan(householdId, '2026-12', [{ categoryName: 'GROCERIES', monthlyLimit: 3000 }]);
    await applyPlan(householdId, '2026-12', [{ categoryName: 'GROCERIES', monthlyLimit: 2800 }]);
    const budgets = await prisma.budget.findMany({ where: { householdId } });
    assert.equal(budgets.length, 1);
    assert.equal(budgets[0]!.monthlyLimit.toNumber(), 2800);
    await assert.rejects(applyPlan(householdId, '2026-12', [{ categoryName: 'SALARY', monthlyLimit: 1 }]));

    const recat = await getRecategorizeSuggestions(householdId, 90, '2026-12-07');
    assert.equal(recat.length, 1);
    assert.equal(recat[0]!.suggested, 'RESTAURANT');

    const preview = await previewImport(householdId, checking.id, [
      { externalId: 'a', date: '2026-11-12', amount: -1200, description: 'MASTERCHEFF' }, // already there
      { externalId: 'b', date: '2026-12-03', amount: -45.9, description: 'Compra no débito - MASTERCHEFF' },
      { externalId: 'c', date: '2026-12-03', amount: -30, description: 'Drogasil 0042' },
      { externalId: 'd', date: '2026-12-04', amount: 250, description: 'Pix recebido Fulano' },
    ]);
    assert.deepEqual(preview.summary, { total: 4, duplicates: 1, new: 3 });
    const [a, b, c, d] = preview.rows;
    assert.equal(a!.status, 'duplicate');
    assert.equal(b!.suggestedCategory, 'RESTAURANT');
    assert.equal(b!.categorySource, 'history');
    assert.equal(c!.suggestedCategory, 'PHARMACY');
    assert.equal(d!.suggestedCategory, 'OTHER_INCOME');
    assert.equal(b!.clientId, importClientId('b'));

    // An imported line is recognised by its clientId on the next preview.
    await prisma.transaction.create({
      data: { householdId, accountId: checking.id, type: 'EXPENSE', categoryName: 'PHARMACY', amount: 30, date: day('2026-12-03'), clientId: c!.clientId },
    });
    const again = await previewImport(householdId, checking.id, [{ externalId: 'c', date: '2026-12-03', amount: -30, description: 'Drogasil 0042' }]);
    assert.equal(again.rows[0]!.status, 'duplicate');

    // A client that builds its own clientId (the apps) is matched by that id, not by externalId.
    const appId = '11111111-2222-5333-8444-555555555555';
    await prisma.transaction.create({
      data: { householdId, accountId: checking.id, type: 'EXPENSE', categoryName: 'PHARMACY', amount: 77, date: day('2026-11-20'), clientId: appId },
    });
    const fromApp = await previewImport(householdId, checking.id, [
      { externalId: '0', clientId: appId, date: '2026-11-28', amount: -77, description: 'Drogasil' },
    ]);
    assert.equal(fromApp.rows[0]!.clientId, appId);
    assert.equal(fromApp.rows[0]!.status, 'duplicate');
  } finally {
    await f.cleanup();
  }
});
