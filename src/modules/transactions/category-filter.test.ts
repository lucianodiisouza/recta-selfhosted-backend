import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFinanceFixture, testPrisma } from '../../test-support/db.js';

// Local auth mode: the test signs its own token (no Firebase involved).
process.env.AUTH_MODE = 'local';
process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-for-hs256-signing';

const { listTransactionsQuerySchema, selectedCategoryNames, MAX_CATEGORY_NAMES_FILTER } = await import(
  './transactions.schema.js'
);

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

const CUSTOM = 'CUSTOM:3f1c2b4a-1111-4222-8333-444455556666';
const parse = (q: Record<string, unknown>) => listTransactionsQuerySchema.safeParse(q);

// --- categoryNames parsing (no database) ---

test('categoryNames splits on commas, trims, drops empty items and duplicates', () => {
  const r = parse({ categoryNames: ` FOOD, HOUSING,,FOOD ,${CUSTOM}, ` });
  assert.ok(r.success, JSON.stringify(r.error?.issues));
  assert.deepEqual(r.data.categoryNames, ['FOOD', 'HOUSING', CUSTOM]);
});

test('categoryNames empty or blank means no filter', () => {
  for (const value of ['', ' ', ',', ' , ,']) {
    const r = parse({ categoryNames: value });
    assert.ok(r.success, `${JSON.stringify(value)}: ${JSON.stringify(r.error?.issues)}`);
    assert.equal(r.data.categoryNames, undefined, JSON.stringify(value));
  }
  const absent = parse({});
  assert.ok(absent.success);
  assert.equal(absent.data.categoryNames, undefined);
});

test('categoryNames also accepts a repeated query param', () => {
  const r = parse({ categoryNames: ['FOOD', 'HOUSING,TRANSPORTATION'] });
  assert.ok(r.success);
  assert.deepEqual(r.data.categoryNames, ['FOOD', 'HOUSING', 'TRANSPORTATION']);
});

test('categoryNames rejects an invalid item', () => {
  assert.equal(parse({ categoryNames: 'FOOD,NOT_A_CATEGORY' }).success, false);
  assert.equal(parse({ categoryNames: 'FOOD,CUSTOM:not-a-uuid' }).success, false);
  assert.equal(parse({ categoryNames: 'food' }).success, false);
});

test(`categoryNames takes at most ${MAX_CATEGORY_NAMES_FILTER} distinct items`, () => {
  const ids = Array.from({ length: 21 }, (_, i) => `CUSTOM:00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
  assert.ok(parse({ categoryNames: ids.slice(0, 20).join(',') }).success);
  assert.equal(parse({ categoryNames: ids.join(',') }).success, false);
  // Duplicates do not count towards the limit.
  assert.ok(parse({ categoryNames: [...ids.slice(0, 20), ...ids.slice(0, 5)].join(',') }).success);
});

test('legacy categoryName is unioned with categoryNames', () => {
  assert.equal(selectedCategoryNames({}), undefined);
  assert.deepEqual(selectedCategoryNames({ categoryName: 'FOOD' }), ['FOOD']);
  assert.deepEqual(selectedCategoryNames({ categoryNames: ['HOUSING'] }), ['HOUSING']);
  assert.deepEqual(selectedCategoryNames({ categoryName: 'FOOD', categoryNames: ['HOUSING', 'FOOD'] }), ['FOOD', 'HOUSING']);
});

// --- GET /transactions with several categories (database) ---

test('GET /transactions filters by any of the categories and keeps categoryName working', dbTest, async () => {
  const { buildApp } = await import('../../app.js');
  const { signJwt } = await import('../../shared/auth/local-auth.js');
  const prisma = await testPrisma();
  const f = await createFinanceFixture('category-filter', 23);
  const app = await buildApp();
  try {
    const token = signJwt(
      { sub: f.user.firebaseUid, email: f.user.email, email_verified: true },
      process.env.AUTH_JWT_SECRET as string,
      600
    );
    const month = '2026-09';
    const monthRange = { gte: new Date(Date.UTC(2026, 8, 1)), lt: new Date(Date.UTC(2026, 9, 1)) };
    const expectedIds = async (names: string[]) =>
      (
        await prisma.transaction.findMany({
          where: { householdId: f.householdId, date: monthRange, categoryName: { in: names } },
          select: { id: true },
        })
      ).map((t) => t.id).sort();

    const list = async (params: string) => {
      const res = await app.inject({
        method: 'GET',
        url: `/transactions?householdId=${f.householdId}&month=${month}&limit=100&${params}`,
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json();
      assert.equal(body.pagination.hasMore, false, 'fixture month fits in one page');
      return { ids: (body.data as Array<{ id: string }>).map((t) => t.id).sort(), total: body.pagination.total as number, rows: body.data as Array<{ categoryName: string | null }> };
    };

    // Several categories: union (OR) of them, nothing else.
    const both = await list('categoryNames=FOOD,HOUSING');
    const expectedBoth = await expectedIds(['FOOD', 'HOUSING']);
    assert.ok(expectedBoth.length > 0, 'fixture has FOOD/HOUSING in the month');
    assert.deepEqual(both.ids, expectedBoth);
    assert.equal(both.total, expectedBoth.length);
    assert.ok(both.rows.every((t) => t.categoryName === 'FOOD' || t.categoryName === 'HOUSING'));
    const food = await expectedIds(['FOOD']);
    const housing = await expectedIds(['HOUSING']);
    assert.ok(food.length > 0 && housing.length > 0, 'both categories present so the union is meaningful');

    // Legacy single categoryName still filters exactly as before.
    assert.deepEqual((await list('categoryName=FOOD')).ids, food);

    // A single item in categoryNames is the same filter.
    assert.deepEqual((await list('categoryNames=FOOD')).ids, food);

    // Both params: union.
    assert.deepEqual((await list('categoryName=FOOD&categoryNames=HOUSING')).ids, expectedBoth);

    // Empty categoryNames: no category filter at all.
    const all = await list('categoryNames=');
    const unfiltered = await list('');
    assert.deepEqual(all.ids, unfiltered.ids);
    assert.ok(all.ids.length > expectedBoth.length);

    // Invalid item: 400, not a silently ignored filter.
    const bad = await app.inject({
      method: 'GET',
      url: `/transactions?householdId=${f.householdId}&categoryNames=FOOD,NOPE`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(bad.statusCode, 400, bad.body);
  } finally {
    await app.close();
    await f.cleanup();
  }
});
