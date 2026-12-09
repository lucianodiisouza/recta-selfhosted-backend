import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientAttachmentUrl, invoicePaymentCardId } from './invoice-payment.js';

test('reads the card id from an invoice payment marker', () => {
  assert.equal(invoicePaymentCardId('invoice_pay:7f3c-card:2026-8'), '7f3c-card');
});

test('any other attachment is not an invoice payment', () => {
  assert.equal(invoicePaymentCardId(null), null);
  assert.equal(invoicePaymentCardId(undefined), null);
  assert.equal(invoicePaymentCardId('https://files/receipt.png'), null);
  assert.equal(invoicePaymentCardId('invoice_pay:broken'), null);
});

test('a client cannot forge an invoice payment marker', () => {
  assert.equal(clientAttachmentUrl('invoice_pay:card:2026-8'), undefined);
  assert.equal(clientAttachmentUrl('invoice_pay:card:2026-8', null), undefined);
});

test('a client cannot rewrite or clear an existing invoice payment marker', () => {
  const stored = 'invoice_pay:card:2026-8';
  assert.equal(clientAttachmentUrl(stored, stored), undefined);
  assert.equal(clientAttachmentUrl('https://files/r.png', stored), undefined);
  assert.equal(clientAttachmentUrl(null, stored), undefined);
});

test('ordinary attachments pass through', () => {
  assert.equal(clientAttachmentUrl(undefined), undefined);
  assert.equal(clientAttachmentUrl('https://files/r.png'), 'https://files/r.png');
  assert.equal(clientAttachmentUrl(null, 'https://files/old.png'), null);
});
