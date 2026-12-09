import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbTest, createFinanceFixture, testPrisma } from '../../test-support/db.js';

// Local auth mode: the test signs its own token (no Firebase involved).
process.env.AUTH_MODE = 'local';
process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-for-hs256-signing';

const { buildApp } = await import('../../app.js');
const { signJwt } = await import('../../shared/auth/local-auth.js');

after(async () => {
  if (dbTest.skip) return;
  await (await testPrisma()).$disconnect();
});

test('GET /transactions/by-category returns data as a JSON array', dbTest, async () => {
  const f = await createFinanceFixture('by-category', 17);
  const app = await buildApp();
  try {
    const token = signJwt(
      { sub: f.user.firebaseUid, email: f.user.email, email_verified: true },
      process.env.AUTH_JWT_SECRET as string,
      600
    );
    const res = await app.inject({
      method: 'GET',
      url: `/transactions/by-category?householdId=${f.householdId}&month=2026-09`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.ok(Array.isArray(body.data), `data is ${JSON.stringify(body.data).slice(0, 80)}`);
    assert.ok(body.data.length > 0);
    for (const row of body.data) {
      assert.equal(typeof row.categoryName, 'string');
      assert.equal(typeof row.total, 'number');
      assert.equal(typeof row.count, 'number');
    }
  } finally {
    await app.close();
    await f.cleanup();
  }
});
