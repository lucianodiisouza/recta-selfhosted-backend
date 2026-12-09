import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { ApiBudgetError, bindApi } from './api-client.js';

test('bindApi stops after the per-request internal call budget', async () => {
  const app = Fastify({ logger: false });
  let hits = 0;
  app.get('/ping', async () => { hits++; return { ok: true }; });
  await app.ready();
  const api = bindApi(app, { headers: {} }, 3);
  for (let i = 0; i < 3; i++) await api('GET', '/ping');
  await assert.rejects(api('GET', '/ping'), ApiBudgetError);
  assert.equal(hits, 3);
  await app.close();
});

test('bindApi refuses new calls once the client disconnected', async () => {
  const app = Fastify({ logger: false });
  let hits = 0;
  app.get('/ping', async () => { hits++; return { ok: true }; });
  await app.ready();
  const socket = { destroyed: false };
  const api = bindApi(app, { headers: {}, raw: { socket } });
  await api('GET', '/ping');
  socket.destroyed = true;
  await assert.rejects(api('GET', '/ping'), /desconectou/);
  assert.equal(hits, 1);
  await app.close();
});
