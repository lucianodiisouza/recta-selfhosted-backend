import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LOG_REDACT_PATHS, pathWithoutQuery, shouldLogRequest, statusClass } from './request-log.js';

test('fast successful requests are not logged', () => {
  assert.equal(shouldLogRequest(200, 30), false);
  assert.equal(shouldLogRequest(204, 500), false);
});

test('errors and slow requests are logged', () => {
  assert.equal(shouldLogRequest(401, 3), true);
  assert.equal(shouldLogRequest(500, 3), true);
  assert.equal(shouldLogRequest(200, 501), true);
});

test('query strings never reach the log', () => {
  assert.equal(pathWithoutQuery('/transactions?search=joao@example.com&limit=20'), '/transactions');
  assert.equal(pathWithoutQuery('/accounts'), '/accounts');
});

test('log redaction covers credentials and tokens', () => {
  for (const path of ['req.headers.authorization', 'req.headers.cookie', '*.password', '*.passwordHash', '*.token']) {
    assert.ok(LOG_REDACT_PATHS.includes(path), path);
  }
});

test('status classes', () => {
  assert.equal(statusClass(200), '2xx');
  assert.equal(statusClass(304), '3xx');
  assert.equal(statusClass(404), '4xx');
  assert.equal(statusClass(503), '5xx');
});
