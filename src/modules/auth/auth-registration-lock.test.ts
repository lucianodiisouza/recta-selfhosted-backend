import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';

// env.ts validates on import; configure a local-mode backend with sign-ups closed.
process.env.DATABASE_URL ??= 'postgresql://user:pass@localhost:5432/recta_test';
process.env.AUTH_MODE = 'local';
process.env.AUTH_JWT_SECRET = 'test-secret-with-at-least-32-characters';
process.env.AUTH_ALLOW_REGISTRATION = 'false';

const { authRoutes, assertRegistrationAllowed } = await import('./auth.routes.js');
const { createErrorHandler } = await import('../../shared/errors/index.js');

test('assertRegistrationAllowed rejects when registration is closed', () => {
  assert.throws(
    () => assertRegistrationAllowed(false),
    (error: unknown) => {
      const err = error as { statusCode?: number; code?: string; message?: string };
      assert.equal(err.statusCode, 403);
      assert.equal(err.code, 'FORBIDDEN');
      assert.match(err.message ?? '', /Registration is closed/);
      return true;
    }
  );
  assert.doesNotThrow(() => assertRegistrationAllowed(true));
});

test('closed registration is advertised and enforced before any account creation', async () => {
  const app = Fastify({ logger: false });
  app.setErrorHandler(createErrorHandler({ exposeDetails: false }));
  await app.register(authRoutes, { prefix: '/auth' });

  const config = await app.inject({ method: 'GET', url: '/auth/config' });
  assert.equal(config.statusCode, 200);
  assert.equal(config.json().authMode, 'local');
  assert.equal(config.json().registrationAllowed, false);

  const register = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: 'new@example.com', password: 'long-enough-password' },
  });
  assert.equal(register.statusCode, 403);
  assert.equal(register.json().error.code, 'FORBIDDEN');

  await app.close();
});
