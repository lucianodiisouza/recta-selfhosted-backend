import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { downstreamHeaders, startProxy, upstreamHeaders } from './proxy.js';

test('drops hop-by-hop and host headers, keeps the rest', () => {
  const headers = upstreamHeaders(
    { host: 'old.example.com', connection: 'keep-alive', authorization: 'Bearer t', 'x-client': 'ios' },
    undefined,
  );
  assert.equal(headers.get('host'), null);
  assert.equal(headers.get('connection'), null);
  assert.equal(headers.get('authorization'), 'Bearer t');
  assert.equal(headers.get('x-client'), 'ios');
});

test('keeps the original client leftmost in X-Forwarded-For', () => {
  assert.equal(upstreamHeaders({ 'x-forwarded-for': '200.1.1.1' }, '10.0.0.2').get('x-forwarded-for'), '200.1.1.1, 10.0.0.2');
  assert.equal(upstreamHeaders({}, '10.0.0.2').get('x-forwarded-for'), '10.0.0.2');
});

test('asks upstream for an uncompressed body', () => {
  assert.equal(upstreamHeaders({ 'accept-encoding': 'gzip, br' }, undefined).get('accept-encoding'), 'identity');
});

test('strips encoding and length from the response, keeps every cookie', () => {
  const upstream = new Headers({ 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': '10' });
  upstream.append('set-cookie', 'a=1');
  upstream.append('set-cookie', 'b=2');
  const out = downstreamHeaders(upstream);
  assert.equal(out['content-type'], 'application/json');
  assert.equal(out['content-encoding'], undefined);
  assert.equal(out['content-length'], undefined);
  assert.deepEqual(out['set-cookie'], ['a=1', 'b=2']);
});

test('forwards method, path, query, body and status end to end', async () => {
  const seen: { method?: string; url?: string; body?: string; xff?: string } = {};
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      Object.assign(seen, { method: req.method, url: req.url, body, xff: req.headers['x-forwarded-for'] });
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = (upstream.address() as AddressInfo).port;

  const previousPort = process.env.PORT;
  process.env.PORT = String(upstreamPort + 1);
  const proxy = await startProxy(`http://127.0.0.1:${upstreamPort}`);
  process.env.PORT = previousPort;

  const res = await fetch(`http://127.0.0.1:${upstreamPort + 1}/transactions?month=10`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '200.1.1.1' },
    body: '{"amount":5}',
  });
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(seen.method, 'POST');
  assert.equal(seen.url, '/transactions?month=10');
  assert.equal(seen.body, '{"amount":5}');
  assert.match(seen.xff ?? '', /^200\.1\.1\.1, /);

  proxy.close();
  upstream.close();
});
