import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { registerEmptyJsonBodyParser } from './empty-json-body.js';

async function post(payload: string) {
  const app = Fastify({ logger: false });
  registerEmptyJsonBodyParser(app);
  app.post('/echo', async (request) => ({ body: request.body ?? null }));
  const res = await app.inject({
    method: 'POST',
    url: '/echo',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    payload,
  });
  await app.close();
  return res;
}

test('empty JSON body is accepted as no body', async () => {
  const res = await post('');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { body: null });
});

test('JSON body is still parsed', async () => {
  const res = await post('{"a":1}');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { body: { a: 1 } });
});

test('invalid JSON is still rejected', async () => {
  const res = await post('{nope');
  assert.equal(res.statusCode, 400);
});

test('prototype poisoning is still rejected', async () => {
  const res = await post('{"__proto__":{"admin":true}}');
  assert.equal(res.statusCode, 400);
});
