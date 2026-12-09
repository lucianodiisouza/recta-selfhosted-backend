import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpScope } from '../../shared/middleware/auth.middleware.js';
import type { ApiCallOptions, HttpMethod } from './api-client.js';
import { createMcpServer } from './server.js';
import { addMonthsIso, splitInstallments } from './tools-accounts-cards.js';
import { uuidv5 } from './uuidv5.js';

interface Call { method: HttpMethod; path: string; query?: ApiCallOptions['query']; body?: any }

const HH = '11111111-1111-4111-8111-111111111111';
const ACC = '22222222-2222-4222-8222-222222222222';
const CARD = '33333333-3333-4333-8333-333333333333';
const TX = '44444444-4444-4444-8444-444444444444';
const EVIL = '../users/me';

async function setup(scopes: McpScope[], respond: (c: Call) => unknown = () => ({ data: {} })) {
  const calls: Call[] = [];
  const log = { info: () => {}, warn: () => {} };
  const server = createMcpServer({
    api: async (method, path, opts = {}) => {
      const c = { method, path, query: opts.query, body: opts.body };
      calls.push(c);
      return respond(c);
    },
    scopes,
    log: log as never,
  });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { text: string }[])[0]!.text;
    let parsed: any = text;
    try { parsed = JSON.parse(text); } catch { /* plain text */ }
    return { isError: Boolean(r.isError), data: parsed };
  };
  return { client, calls, call, close: () => Promise.all([client.close(), server.close()]) };
}

const READ = ['recta_get_account', 'recta_get_accounts_summary', 'recta_get_card_invoice'];
const WRITE = [
  'recta_adjust_account_balance', 'recta_allocate_card_limit', 'recta_create_account', 'recta_create_installment_purchase',
  'recta_deallocate_card_limit', 'recta_delete_bank_account', 'recta_delete_installments', 'recta_pay_card_invoice',
  'recta_undo_card_payment', 'recta_update_account',
];
const DESTRUCTIVE = ['recta_delete_bank_account', 'recta_delete_installments', 'recta_undo_card_payment'];
const ALL = new Set([...READ, ...WRITE]);

const cardRow = {
  id: CARD, householdId: HH, name: 'Nubank', type: 'CREDIT', balance: 1200, currency: 'BRL', isActive: true,
  excludeFromTotal: false, color: '#820AD1', icon: null, creditLimit: 5000, totalLimit: '5000', availableLimit: '3800',
  limitAdjustment: 0, closingDay: 7, dueDay: 15, bestDayOffset: 10, linkedAccountId: ACC, status: 'ACTIVE',
  createdAt: '2026-01-01', updatedAt: '2026-01-02',
};
const bankRow = {
  id: ACC, householdId: HH, name: 'Conta', type: 'CHECKING', balance: 300, currency: 'BRL', isActive: true,
  excludeFromTotal: false, color: null, availableBalance: '250', allocatedBalance: '50', totalBalance: '300',
};

test('scopes: read tools always, write tools only with write; annotations', async () => {
  const r = await setup(['read']);
  const readNames = (await r.client.listTools()).tools.map((t) => t.name).filter((n) => ALL.has(n)).sort();
  assert.deepEqual(readNames, READ);
  await r.close();

  const w = await setup(['read', 'write']);
  const tools = (await w.client.listTools()).tools.filter((t) => ALL.has(t.name));
  assert.deepEqual(tools.map((t) => t.name).sort(), [...READ, ...WRITE].sort());
  for (const t of tools) {
    assert.equal(t.annotations?.readOnlyHint, READ.includes(t.name), t.name);
    assert.equal(Boolean(t.annotations?.destructiveHint), DESTRUCTIVE.includes(t.name), t.name);
  }
  const byName = new Map(tools.map((t) => [t.name, t]));
  for (const n of ['recta_create_account', 'recta_pay_card_invoice', 'recta_create_installment_purchase', 'recta_allocate_card_limit']) {
    assert.equal(byName.get(n)!.annotations?.idempotentHint, false, n);
  }
  for (const n of DESTRUCTIVE) assert.match(byName.get(n)!.description!, /confirme com o usuário antes/i, n);
  assert.ok(!JSON.stringify(tools).includes('—'));
  await w.close();
});

test('every path id rejects a path-injection value without calling the API', async () => {
  const s = await setup(['read', 'write']);
  const cases: [string, Record<string, unknown>][] = [
    ['recta_get_account', { accountId: EVIL }],
    ['recta_get_card_invoice', { accountId: EVIL }],
    ['recta_get_card_invoice', { accountId: CARD, month: '2026-13' }],
    ['recta_get_card_invoice', { accountId: CARD, month: '../x' }],
    ['recta_update_account', { accountId: EVIL, name: 'x' }],
    ['recta_adjust_account_balance', { accountId: EVIL, newBalance: 1 }],
    ['recta_delete_bank_account', { accountId: EVIL }],
    ['recta_pay_card_invoice', { accountId: EVIL, sourceAccountId: ACC, month: '2026-11' }],
    ['recta_pay_card_invoice', { accountId: CARD, sourceAccountId: ACC, month: '2026-11/x' }],
    ['recta_undo_card_payment', { accountId: EVIL, transactionId: TX }],
    ['recta_undo_card_payment', { accountId: CARD, transactionId: EVIL }],
    ['recta_create_installment_purchase', { accountId: EVIL, categoryName: 'FOOD', totalAmount: 10, installments: 2, date: '2026-12-01' }],
    ['recta_delete_installments', { transactionId: EVIL }],
    ['recta_allocate_card_limit', { accountId: ACC, creditCardId: EVIL, amount: 1, date: '2026-12-01' }],
  ];
  for (const [name, args] of cases) {
    const r = await s.call(name, args);
    assert.equal(r.isError, true, `${name} ${JSON.stringify(args)}`);
  }
  assert.equal(s.calls.length, 0);
  await s.close();
});

test('read tools: get_account, summary', async () => {
  const s = await setup(['read'], (c) => {
    if (c.path === `/accounts/${CARD}`) return { data: cardRow };
    if (c.path === `/accounts/${ACC}`) return { data: bankRow };
    return { data: { totalAccounts: 2 } };
  });
  const card = await s.call('recta_get_account', { accountId: CARD });
  assert.deepEqual(card.data, {
    id: CARD, householdId: HH, name: 'Nubank', type: 'CREDIT', balance: 1200, currency: 'BRL', isActive: true,
    excludeFromTotal: false, color: '#820AD1', creditLimit: 5000, totalLimit: 5000, availableLimit: 3800,
    closingDay: 7, dueDay: 15, bestDayOffset: 10, linkedAccountId: ACC,
  });
  const bank = await s.call('recta_get_account', { accountId: ACC });
  assert.equal(bank.data.availableBalance, 250);
  assert.equal(bank.data.allocatedBalance, 50);
  assert.equal(bank.data.closingDay, undefined);

  await s.call('recta_get_accounts_summary', { householdId: HH });
  await s.call('recta_get_accounts_summary', {});
  assert.deepEqual(s.calls.map((c) => [c.method, c.path, c.query]), [
    ['GET', `/accounts/${CARD}`, undefined],
    ['GET', `/accounts/${ACC}`, undefined],
    ['GET', '/accounts/summary', { householdId: HH }],
    ['GET', '/accounts/summary', { householdId: undefined }],
  ]);
  await s.close();
});

test('get_card_invoice: paginates, computes period/due date/status, trims items', async () => {
  const item = (i: number) => ({
    id: `t${i}`, date: '2026-11-10T00:00:00.000Z', type: 'EXPENSE', amount: '10.5', categoryName: 'FOOD',
    description: 'Mercado', paid: false, installmentNumber: 2, totalInstallments: 3, attachmentUrl: null, userId: 'u', householdId: HH,
  });
  const s = await setup(['read'], (c) => {
    if (c.path === `/accounts/${CARD}`) return { data: cardRow };
    const page = c.query?.cursor ? 2 : 1;
    return {
      data: {
        accountId: CARD, month: '2026-11', previousBalance: 0, currentExpenses: 1050, currentPayments: 100, total: 950, isPaid: false,
        paymentTransactions: [{ id: TX, date: '2026-11-12T00:00:00.000Z', amount: '100', accountId: ACC, attachmentUrl: `invoice_pay:${CARD}:2026-10` }],
        invoiceTransactions: Array.from({ length: 100 }, (_, i) => item(page * 1000 + i)),
      },
      pagination: { hasMore: page === 1, nextCursor: 'c2', total: 200 },
    };
  });
  const r = await s.call('recta_get_card_invoice', { accountId: CARD, month: '2026-11', maxItems: 150 });
  assert.equal(r.isError, false);
  assert.deepEqual(s.calls.map((c) => [c.method, c.path, c.query]), [
    ['GET', `/accounts/${CARD}`, undefined],
    ['GET', `/transactions/credit-cards/${CARD}/invoice/2026-11`, { householdId: HH, limit: 100, cursor: undefined }],
    ['GET', `/transactions/credit-cards/${CARD}/invoice/2026-11`, { householdId: HH, limit: 100, cursor: 'c2' }],
  ]);
  assert.deepEqual(r.data.period, { start: '2026-10-07', end: '2026-11-06' });
  assert.equal(r.data.dueDate, '2026-11-15');
  assert.equal(r.data.status, 'OVERDUE'); // closed and past due on 2026-12-09 or later
  assert.equal(r.data.total, 950);
  assert.equal(r.data.itemsCount, 200);
  assert.equal(r.data.itemsShown, 150);
  assert.deepEqual(r.data.items[0], {
    id: 't1000', date: '2026-11-10', type: 'EXPENSE', amount: 10.5, category: 'FOOD', description: 'Mercado', paid: false, installment: '2/3',
  });
  assert.deepEqual(r.data.payments, [{ id: TX, date: '2026-11-12', amount: 100, sourceAccountId: ACC }]);
  assert.ok(!JSON.stringify(r.data).includes('invoice_pay'));
  await s.close();

  // Not a card: error, no invoice call.
  const n = await setup(['read'], () => ({ data: bankRow }));
  const e = await n.call('recta_get_card_invoice', { accountId: ACC });
  assert.equal(e.isError, true);
  assert.equal(n.calls.length, 1);
  await n.close();
});

test('account write tools hit the right routes', async () => {
  const s = await setup(['read', 'write'], (c) => {
    if (c.path === '/accounts' || c.method === 'PATCH') return { data: cardRow };
    if (c.path.endsWith('/adjust-balance')) {
      return { data: { account: { ...bankRow, balance: '500' }, adjustment: { id: TX, date: '2026-12-01T00:00:00.000Z', amount: '200', categoryName: 'OTHER_INCOME', notes: 'Previous balance: 300' } } };
    }
    if (c.method === 'DELETE') return { data: { id: ACC, householdId: HH, deletedTransactions: 4 } };
    return { data: {} };
  });

  const noClosing = await s.call('recta_create_account', { name: 'Card', type: 'CREDIT' });
  assert.equal(noClosing.isError, true);
  assert.equal(s.calls.length, 0);

  const created = await s.call('recta_create_account', { name: 'Nubank', type: 'CREDIT', closingDay: 7, dueDay: 15, creditLimit: 5000, linkedAccountId: ACC });
  assert.deepEqual(s.calls.at(-1), {
    method: 'POST', path: '/accounts', query: undefined,
    body: { name: 'Nubank', type: 'CREDIT', balance: 0, currency: 'BRL', closingDay: 7, dueDay: 15, creditLimit: 5000, linkedAccountId: ACC },
  });
  assert.equal(created.data.availableLimit, 3800);

  await s.call('recta_update_account', { accountId: CARD, isActive: false, availableLimit: 1000, linkedAccountId: null });
  assert.deepEqual(s.calls.at(-1), {
    method: 'PATCH', path: `/accounts/${CARD}`, query: undefined, body: { isActive: false, availableLimit: 1000, linkedAccountId: null },
  });
  assert.equal((await s.call('recta_update_account', { accountId: CARD })).isError, true);

  const adj = await s.call('recta_adjust_account_balance', { accountId: ACC, newBalance: 500, reason: 'banco', date: '2026-12-01' });
  assert.deepEqual(s.calls.at(-1), {
    method: 'POST', path: `/accounts/${ACC}/adjust-balance`, query: undefined, body: { newBalance: 500, reason: 'banco', date: '2026-12-01' },
  });
  assert.equal(adj.data.account.balance, 500);
  assert.deepEqual(adj.data.adjustment, { id: TX, date: '2026-12-01', amount: 200, category: 'OTHER_INCOME' });

  const d1 = await s.call('recta_delete_bank_account', { accountId: ACC });
  assert.deepEqual(s.calls.at(-1), { method: 'DELETE', path: `/accounts/${ACC}`, query: undefined, body: undefined });
  assert.deepEqual(d1.data, { deleted: ACC, deletedTransactions: 4 });
  await s.call('recta_delete_bank_account', { accountId: ACC, deleteTransactions: true });
  assert.deepEqual(s.calls.at(-1)!.query, { deleteTransactions: true });
  await s.close();
});

test('card write tools: pay, undo, allocations', async () => {
  const s = await setup(['read', 'write'], (c) => {
    if (c.path.endsWith('/pay-invoice')) {
      return { data: {
        paymentTransaction: { id: TX, date: '2026-12-05T00:00:00.000Z', amount: '950', accountId: ACC, attachmentUrl: 'invoice_pay:x' },
        creditCardAccount: { ...cardRow, balance: '250' }, sourceAccount: { ...bankRow, balance: '-650' }, invoiceTotal: 950, paidAmount: 950,
      } };
    }
    if (c.path.includes('/undo-payment/')) return { data: { creditCardAccount: cardRow, sourceAccount: bankRow, undoneTransaction: { id: TX } } };
    if (c.path.endsWith('allocations')) return { data: { id: TX, date: '2026-12-01T00:00:00.000Z', amount: '100', accountId: ACC, relatedEntityId: CARD, description: 'Conta → Nubank', notes: 'x' } };
    return { data: {} };
  });

  const p = await s.call('recta_pay_card_invoice', { accountId: CARD, sourceAccountId: ACC, month: '2026-11', externalId: 'pay-1' });
  assert.deepEqual(s.calls.at(-1), {
    method: 'POST', path: `/transactions/credit-cards/${CARD}/pay-invoice`, query: undefined,
    body: { sourceAccountId: ACC, month: '2026-11', clientId: uuidv5('pay-1') },
  });
  assert.deepEqual(p.data, {
    payment: { id: TX, date: '2026-12-05', amount: 950, sourceAccountId: ACC },
    paidAmount: 950,
    invoiceTotal: 950,
    card: { id: CARD, name: 'Nubank', balance: 250, availableLimit: 3800 },
    sourceAccount: { id: ACC, name: 'Conta', balance: -650 },
  });

  const u = await s.call('recta_undo_card_payment', { accountId: CARD, transactionId: TX });
  assert.deepEqual([s.calls.at(-1)!.method, s.calls.at(-1)!.path], ['DELETE', `/transactions/credit-cards/${CARD}/undo-payment/${TX}`]);
  assert.equal(u.data.undone, TX);

  const a = await s.call('recta_allocate_card_limit', { accountId: ACC, creditCardId: CARD, amount: 100, date: '2026-12-01', externalId: 'al-1' });
  assert.deepEqual(s.calls.at(-1), {
    method: 'POST', path: '/transactions/allocations', query: undefined,
    body: { accountId: ACC, creditCardId: CARD, amount: 100, date: '2026-12-01', clientId: uuidv5('al-1') },
  });
  assert.deepEqual(a.data, { id: TX, date: '2026-12-01', amount: 100, accountId: ACC, creditCardId: CARD, description: 'Conta → Nubank' });

  await s.call('recta_deallocate_card_limit', { householdId: HH, accountId: ACC, creditCardId: CARD, amount: 50, date: '2026-12-02' });
  assert.deepEqual(s.calls.at(-1), {
    method: 'POST', path: '/transactions/deallocations', query: undefined,
    body: { householdId: HH, accountId: ACC, creditCardId: CARD, amount: 50, date: '2026-12-02' },
  });
  await s.close();
});

test('installments: split, dates, idempotent ids, card forces paid; delete with scope', async () => {
  assert.deepEqual(splitInstallments(100, 3), [33.34, 33.33, 33.33]);
  assert.equal(addMonthsIso('2026-01-31', 1), '2026-02-28');
  assert.equal(addMonthsIso('2026-11-15', 3), '2027-02-15');

  const s = await setup(['read', 'write'], (c) => {
    if (c.path === `/accounts/${CARD}`) return { data: cardRow };
    if (c.path === `/accounts/${ACC}`) return { data: bankRow };
    if (c.path === '/transactions/batch') return { data: { count: c.body.transactions.length, replayed: 0 } };
    return { data: { count: 3 } };
  });

  const r = await s.call('recta_create_installment_purchase', {
    accountId: CARD, categoryName: 'ONLINE_SHOPPING', totalAmount: 100, installments: 3, date: '2026-12-08', description: 'Fone', paid: false, externalId: 'buy-1',
  });
  assert.equal(r.isError, false);
  const batch = s.calls.at(-1)!;
  assert.equal(batch.path, '/transactions/batch');
  assert.equal(batch.body.householdId, HH);
  assert.deepEqual(batch.body.transactions[0], {
    accountId: CARD, categoryName: 'ONLINE_SHOPPING', amount: 33.34, date: '2026-12-08', description: 'Fone', paid: true,
    installmentId: uuidv5('buy-1'), installmentNumber: 1, totalInstallments: 3, clientId: uuidv5('buy-1#1'),
  });
  assert.deepEqual(batch.body.transactions.map((t: any) => [t.date, t.amount, t.installmentNumber]), [
    ['2026-12-08', 33.34, 1], ['2027-01-08', 33.33, 2], ['2027-02-08', 33.33, 3],
  ]);
  assert.equal(r.data.created, 3);
  assert.equal(r.data.installmentId, uuidv5('buy-1'));

  await s.call('recta_create_installment_purchase', {
    accountId: ACC, householdId: HH, categoryName: 'FOOD', totalAmount: 10, installments: 2, date: '2026-12-01',
  });
  const bank = s.calls.at(-1)!.body;
  assert.equal(bank.transactions[0].paid, false);
  assert.equal(bank.transactions[0].clientId, undefined);
  assert.match(bank.transactions[0].installmentId, /^[0-9a-f-]{36}$/);

  const d = await s.call('recta_delete_installments', { transactionId: TX });
  assert.deepEqual(s.calls.at(-1), { method: 'DELETE', path: `/transactions/${TX}/installments`, query: { scope: 'all' }, body: undefined });
  assert.deepEqual(d.data, { deleted: 3, scope: 'all' });
  await s.call('recta_delete_installments', { transactionId: TX, scope: 'subsequent' });
  assert.deepEqual(s.calls.at(-1)!.query, { scope: 'subsequent' });

  assert.equal((await s.call('recta_create_installment_purchase', {
    accountId: ACC, categoryName: 'FOOD', totalAmount: 10, installments: 1, date: '2026-12-01',
  })).isError, true);
  await s.close();
});
