import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTrustProxy } from './trust-proxy.js';

test('unset/false trusts nobody', () => {
  for (const v of [undefined, '', 'false', '0', 'no', 'off', ' FALSE ']) {
    assert.equal(parseTrustProxy(v), false, String(v));
  }
});

test('hop count is accepted within bounds', () => {
  assert.equal(parseTrustProxy('1'), 1);
  assert.equal(parseTrustProxy('2'), 2);
  assert.throws(() => parseTrustProxy('11'));
});

test('proxy IP/CIDR allowlist is accepted', () => {
  assert.deepEqual(parseTrustProxy('172.18.0.1'), ['172.18.0.1']);
  assert.deepEqual(parseTrustProxy('172.18.0.0/16, 10.0.0.1'), ['172.18.0.0/16', '10.0.0.1']);
  assert.deepEqual(parseTrustProxy('2001:db8::/32'), ['2001:db8::/32']);
});

test('bare true and garbage are rejected (never trust arbitrary XFF)', () => {
  for (const v of ['true', 'yes', 'on', 'proxy', '999.1.1.1', '10.0.0.0/33', '1.2.3.4, evil', '-1', '1.5']) {
    assert.throws(() => parseTrustProxy(v), Error, v);
  }
});
