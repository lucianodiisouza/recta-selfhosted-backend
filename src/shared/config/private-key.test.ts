import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { normalizePrivateKey } from './private-key.js';

const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIB+/=\nABCD\n-----END PRIVATE KEY-----';

test('unescapes \\n newlines', () => {
  assert.equal(normalizePrivateKey(pem.replace(/\n/g, '\\n')), pem);
});

test('unescapes double-escaped \\\\n newlines (Coolify)', () => {
  assert.equal(normalizePrivateKey(pem.replace(/\n/g, '\\\\n')), pem);
});

test('keeps real newlines and drops wrapping quotes and whitespace', () => {
  assert.equal(normalizePrivateKey(pem), pem);
  assert.equal(normalizePrivateKey(`"${pem.replace(/\n/g, '\\n')}"\n`), pem);
});

test('a real key survives the double escape and still parses', () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const real = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const mangled = real.replace(/\n/g, '\\\\n');
  assert.doesNotThrow(() => crypto.createPrivateKey(normalizePrivateKey(mangled)));
});
