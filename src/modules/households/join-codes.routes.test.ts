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

const auth = (user: { firebaseUid: string; email: string }) => ({
  authorization: `Bearer ${signJwt({ sub: user.firebaseUid, email: user.email, email_verified: true }, process.env.AUTH_JWT_SECRET as string, 600)}`,
});

test('join code routes: owner shares, guest previews and joins, a guest cannot create codes', dbTest, async () => {
  const prisma = await testPrisma();
  const f = await createFixtureHousehold('join-routes');
  const guest = await prisma.user.create({
    data: { firebaseUid: `test-guest-${Math.random().toString(36).slice(2, 10)}`, email: `guest.${Math.random().toString(36).slice(2, 8)}@test.local` },
  });
  const app = await buildApp();
  try {
    const created = await app.inject({
      method: 'POST', url: `/households/${f.household.id}/join-codes`, headers: auth(f.user), payload: { role: 'EDITOR' },
    });
    assert.equal(created.statusCode, 201, created.body);
    const { code, role } = created.json().data;
    assert.equal(role, 'EDITOR');

    const active = await app.inject({ method: 'GET', url: `/households/${f.household.id}/join-codes/active`, headers: auth(f.user) });
    assert.equal(active.json().data.code, code);

    const preview = await app.inject({ method: 'GET', url: `/households/join/${code}`, headers: auth(guest) });
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(preview.json().data.householdName, f.household.name);

    const joined = await app.inject({ method: 'POST', url: `/households/join/${code}`, headers: auth(guest) });
    assert.equal(joined.statusCode, 201, joined.body);
    assert.equal(joined.json().data.householdId, f.household.id);

    const again = await app.inject({ method: 'POST', url: `/households/join/${code}`, headers: auth(guest) });
    assert.equal(again.statusCode, 404);
    assert.equal(again.json().error.code, 'JOIN_CODE_INVALID');

    // The guest is an EDITOR now, not the owner
    const forbidden = await app.inject({ method: 'POST', url: `/households/${f.household.id}/join-codes`, headers: auth(guest), payload: {} });
    assert.equal(forbidden.statusCode, 403);

    const active2 = await app.inject({ method: 'GET', url: `/households/${f.household.id}/join-codes/active`, headers: auth(f.user) });
    assert.equal(active2.json().data, null);
  } finally {
    await app.close();
    await f.cleanup();
    await prisma.user.delete({ where: { id: guest.id } }).catch(() => undefined);
  }
});
