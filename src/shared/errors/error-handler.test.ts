import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { UnauthorizedError } from './app-error.js';

// env.ts validates on import; provide the one required variable.
process.env.DATABASE_URL ??= 'postgresql://user:pass@localhost:5432/test';
const { createErrorHandler } = await import('./error-handler.js');

async function requestWith(exposeDetails: boolean, error: Error) {
  const app = Fastify({ logger: false });
  app.setErrorHandler(createErrorHandler({ exposeDetails }));
  app.get('/boom', async () => {
    throw error;
  });
  const res = await app.inject({ method: 'GET', url: '/boom' });
  await app.close();
  return { status: res.statusCode, body: res.json() };
}

test('AppError omits stack when details are not exposed', async () => {
  const { status, body } = await requestWith(false, new UnauthorizedError('Bearer token required'));
  assert.equal(status, 401);
  assert.deepEqual(body, {
    success: false,
    error: { code: 'UNAUTHORIZED', message: 'Bearer token required' },
  });
});

test('AppError includes stack when details are exposed', async () => {
  const { body } = await requestWith(true, new UnauthorizedError('Bearer token required'));
  assert.equal(body.error.code, 'UNAUTHORIZED');
  assert.equal(body.error.message, 'Bearer token required');
  assert.match(body.error.stack, /Bearer token required/);
});

test('unknown error hides message and stack when details are not exposed', async () => {
  const { status, body } = await requestWith(false, new Error('db password is hunter2'));
  assert.equal(status, 500);
  assert.deepEqual(body, {
    success: false,
    error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' },
  });
});

test('unknown error includes message and stack when details are exposed', async () => {
  const { body } = await requestWith(true, new Error('kaboom'));
  assert.equal(body.error.message, 'kaboom');
  assert.ok(body.error.stack);
});

test('Fastify client errors keep their 4xx status', async () => {
  const tooMany = Object.assign(new Error('Rate limit exceeded, retry in 1 minute'), { statusCode: 429 });
  const { status, body } = await requestWith(false, tooMany);
  assert.equal(status, 429);
  assert.deepEqual(body, {
    success: false,
    error: { code: 'RATE_LIMITED', message: 'Rate limit exceeded, retry in 1 minute' },
  });
});
