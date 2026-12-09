import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpScope } from '../../shared/middleware/auth.middleware.js';
import { ApiCallError, type ApiCallOptions, type HttpMethod } from './api-client.js';
import { createMcpServer, MCP_INSTRUCTIONS } from './server.js';
import { MAX_BATCH_ITEMS } from './tools.js';
import { uuidv5 } from './uuidv5.js';

interface Call { method: HttpMethod; path: string; query?: ApiCallOptions['query']; body?: any }

const HH = '11111111-1111-4111-8111-111111111111';
const ACC = '22222222-2222-4222-8222-222222222222';
const ACC2 = '33333333-3333-4333-8333-333333333333';
const TX = '44444444-4444-4444-8444-444444444444';

/** Connects a client to a server built with a fake API; `respond` decides each answer. */
async function setup(scopes: McpScope[], respond: (c: Call) => unknown = () => ({ data: {} })) {
  const calls: Call[] = [];
  const logs: Record<string, unknown>[] = [];
  const log = { info: (o: Record<string, unknown>) => logs.push(o), warn: (o: Record<string, unknown>) => logs.push(o) };
  const server = createMcpServer({
    api: async (method, path, opts = {}) => {
      const c = { method, path, query: opts.query, body: opts.body };
      calls.push(c);
      return respond(c);
    },
    scopes,
    log: log as never,
    grantId: 'grant-1',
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
  return { client, calls, logs, call, close: () => Promise.all([client.close(), server.close()]) };
}

const WRITE_TOOLS = [
  'recta_create_category',
  'recta_create_transactions',
  'recta_create_transfer',
  'recta_delete_transaction',
  'recta_update_transactions',
];
const READ_TOOLS = [
  'recta_dashboard_summary',
  'recta_financial_health',
  'recta_list_accounts',
  'recta_list_budgets',
  'recta_list_categories',
  'recta_list_households',
  'recta_list_recurring',
  'recta_list_savings_goals',
  'recta_list_transactions',
  'recta_match_statement',
  'recta_whoami',
];

test('uuidv5 matches the local recta-mcp implementation', () => {
  // Values computed with recta-mcp/src/server.js uuidv5().
  assert.equal(uuidv5('abc'), '6e559e96-dff0-5dc6-82f8-368763ef23a1');
  assert.equal(uuidv5('nubank|2026-12-01T10:00|-42.50|Padaria São João'), 'cdd1dc56-b1e5-56ae-86f2-e9c30ab66022');
});

test('read scope lists only read tools, all with readOnlyHint', async () => {
  const s = await setup(['read']);
  const { tools } = await s.client.listTools();
  // Core tools of tools.ts; the area files (tools-*.ts) check their own.
  const names = tools.map((t) => t.name);
  for (const name of READ_TOOLS) assert.ok(names.includes(name), name);
  for (const name of WRITE_TOOLS) assert.ok(!names.includes(name), name);
  for (const t of tools) assert.equal(t.annotations?.readOnlyHint, true, t.name);
  assert.equal(s.client.getInstructions(), MCP_INSTRUCTIONS);
  await s.close();
});

test('write scope adds the write tools; delete is destructive', async () => {
  const s = await setup(['read', 'write']);
  const { tools } = await s.client.listTools();
  const names = tools.map((t) => t.name);
  for (const name of [...READ_TOOLS, ...WRITE_TOOLS]) assert.ok(names.includes(name), name);
  assert.equal(new Set(names).size, names.length, 'no duplicate tool names');
  const byName = new Map(tools.map((t) => [t.name, t]));
  for (const name of WRITE_TOOLS) assert.equal(byName.get(name)!.annotations?.readOnlyHint, false, name);
  assert.equal(byName.get('recta_delete_transaction')!.annotations?.destructiveHint, true);
  await s.close();
});

test('no text has an em-dash', async () => {
  const s = await setup(['read', 'write']);
  const { tools } = await s.client.listTools();
  assert.ok(!MCP_INSTRUCTIONS.includes('\u2014'));
  assert.ok(!JSON.stringify(tools).includes('\u2014'));
  await s.close();
});

test('read tools hit the right routes', async () => {
  const s = await setup(['read'], (c) => {
    if (c.path === '/households') return { data: [{ id: 'newer', createdAt: '2026-05-01T00:00:00Z' }, { id: HH, createdAt: '2025-01-01T00:00:00Z' }] };
    if (c.path === '/accounts') return { data: [{ id: ACC, name: 'Nu', type: 'CHECKING', balance: 10, isActive: true, extra: 1 }] };
    if (c.path === '/users/me') return { data: { id: 'u', email: 'a@b.c', displayName: 'A', isPremium: false, secret: 'x' } };
    return { data: { ok: c.path } };
  });

  assert.deepEqual((await s.call('recta_whoami')).data, { id: 'u', email: 'a@b.c', displayName: 'A', isPremium: false });
  assert.deepEqual((await s.call('recta_list_accounts', { householdId: HH })).data, [
    { id: ACC, name: 'Nu', type: 'CHECKING', balance: 10, isActive: true },
  ]);
  await s.call('recta_list_categories', { householdId: HH });
  await s.call('recta_list_recurring', {});
  await s.call('recta_list_recurring', { activeOnly: false });
  await s.call('recta_list_budgets', { month: '2026-11' });
  await s.call('recta_list_savings_goals', { householdId: HH });
  await s.call('recta_financial_health', {});
  s.calls.length = 0;

  // Dashboard without householdId resolves the personal (oldest) household.
  await s.call('recta_dashboard_summary', { month: '2026-10' });
  assert.deepEqual(s.calls.map((c) => [c.method, c.path, c.query]), [
    ['GET', '/households', undefined],
    ['GET', '/dashboard/overview', { householdId: HH, month: '2026-10' }],
  ]);
  await s.close();

  const t = await setup(['read']);
  await t.call('recta_list_categories', { householdId: HH });
  await t.call('recta_list_recurring', {});
  await t.call('recta_list_recurring', { activeOnly: false });
  await t.call('recta_list_budgets', { month: '2026-11' });
  await t.call('recta_list_savings_goals', { householdId: HH });
  await t.call('recta_financial_health', {});
  await t.call('recta_dashboard_summary', { householdId: HH });
  assert.deepEqual(t.calls.map((c) => [c.method, c.path, c.query]), [
    ['GET', '/categories', { householdId: HH }],
    ['GET', '/recurring-transactions', { householdId: undefined, isActive: true }],
    ['GET', '/recurring-transactions', { householdId: undefined, isActive: undefined }],
    ['GET', '/budgets/summary', { householdId: undefined, month: '2026-11' }],
    ['GET', '/savings-goals', { householdId: HH }],
    ['GET', '/insights/health', { householdId: undefined }],
    ['GET', '/dashboard/overview', { householdId: HH, month: new Date().toISOString().slice(0, 7) }],
  ]);
  await t.close();
});

test('list_transactions paginates until maxItems', async () => {
  const s = await setup(['read'], (c) => {
    const page = c.query?.cursor ? 2 : 1;
    const data = Array.from({ length: 100 }, (_, i) => ({
      id: `${page}-${i}`, date: '2026-12-01T00:00:00.000Z', type: 'EXPENSE', amount: '1.5', paid: true, accountId: ACC,
    }));
    return { data, pagination: { hasMore: page === 1, nextCursor: 'c2' } };
  });
  const r = await s.call('recta_list_transactions', { startDate: '2026-12-01', maxItems: 150 });
  assert.equal(r.data.count, 150);
  assert.deepEqual(r.data.transactions[0], {
    id: '1-0', date: '2026-12-01', type: 'EXPENSE', amount: 1.5, accountId: ACC, paid: true,
  });
  assert.deepEqual(s.calls.map((c) => c.query), [
    { startDate: '2026-12-01', limit: 100, cursor: undefined },
    { startDate: '2026-12-01', limit: 100, cursor: 'c2' },
  ]);
  await s.close();
});

test('match_statement: by clientId, by amount+date, pending, missing', async () => {
  const s = await setup(['read'], () => ({
    data: [
      { id: 'a', date: '2026-12-01T00:00:00.000Z', amount: '42.5', accountId: ACC, paid: true, clientId: uuidv5('line-1') },
      { id: 'b', date: '2026-12-03T00:00:00.000Z', amount: '10', accountId: ACC, paid: true },
      { id: 'c', date: '2026-12-05T00:00:00.000Z', amount: '99.9', accountId: ACC, paid: false, description: 'Luz' },
      { id: 'd', date: '2026-12-05T00:00:00.000Z', amount: '7', accountId: ACC2, paid: true },
    ],
    pagination: { hasMore: false },
  }));
  const r = await s.call('recta_match_statement', {
    accountId: ACC,
    rows: [
      { externalId: 'line-1', date: '2026-12-01', amount: -42.5 },
      { externalId: 'line-2', date: '2026-12-04', amount: -10 },
      { externalId: 'line-3', date: '2026-12-06', amount: -99.9 },
      { externalId: 'line-4', date: '2026-12-05', amount: -7 },
    ],
  });
  assert.equal(s.calls[0]!.path, '/transactions');
  assert.equal(s.calls[0]!.query?.startDate, '2026-11-29');
  assert.equal(s.calls[0]!.query?.endDate, '2026-12-08');
  assert.equal(r.data.alreadyInRecta, 2);
  assert.deepEqual(r.data.missing.map((m: { externalId: string }) => m.externalId), ['line-4']);
  assert.deepEqual(r.data.pendingMatches, [
    { externalId: 'line-3', date: '2026-12-06', amount: -99.9, rectaId: 'c', rectaDescription: 'Luz', rectaDate: '2026-12-05' },
  ]);
  await s.close();
});

test('create_transactions: externalId becomes clientId, chunks of 100, dryRun skips the API', async () => {
  const s = await setup(['read', 'write'], (c) => ({ data: { count: (c.body as any).transactions.length - 1, replayed: 1 } }));
  const tx = (i: number) => ({
    accountId: ACC, categoryName: 'FOOD', amount: 1.1, date: '2026-12-01', externalId: `ext-${i}`,
  });
  const dry = await s.call('recta_create_transactions', { dryRun: true, transactions: [tx(1), tx(2)] });
  assert.deepEqual(dry.data, { dryRun: true, count: 2, totalsByCategory: { FOOD: 2.2 } });
  assert.equal(s.calls.length, 0);

  const r = await s.call('recta_create_transactions', {
    householdId: HH,
    transactions: Array.from({ length: 150 }, (_, i) => tx(i)),
  });
  assert.equal(r.isError, false);
  assert.deepEqual(s.calls.map((c) => [c.method, c.path, (c.body as any).transactions.length]), [
    ['POST', '/transactions/batch', 100],
    ['POST', '/transactions/batch', 50],
  ]);
  const first = (s.calls[0]!.body as any).transactions[0];
  assert.deepEqual(first, { accountId: ACC, categoryName: 'FOOD', amount: 1.1, date: '2026-12-01', paid: true, clientId: uuidv5('ext-0') });
  assert.equal((s.calls[0]!.body as any).householdId, HH);
  assert.deepEqual(r.data, { created: 148, alreadyExisted: 2, totalsByCategory: { FOOD: 165 } });
  await s.close();
});

test('batch tools reject more than MAX_BATCH_ITEMS items', async () => {
  const s = await setup(['read', 'write']);
  const many = Array.from({ length: MAX_BATCH_ITEMS + 1 }, () => ({
    accountId: ACC, categoryName: 'FOOD', amount: 1, date: '2026-12-01',
  }));
  const r = await s.call('recta_create_transactions', { transactions: many });
  assert.equal(r.isError, true);
  const u = await s.call('recta_update_transactions', {
    updates: Array.from({ length: MAX_BATCH_ITEMS + 1 }, () => ({ transactionId: TX, paid: true })),
  });
  assert.equal(u.isError, true);
  assert.equal(s.calls.length, 0);
  await s.close();
});

test('write tools hit the right routes', async () => {
  const s = await setup(['read', 'write'], (c) => {
    if (c.path === '/transactions/transfers') return { data: { id: TX, date: '2026-12-02T00:00:00.000Z', type: 'TRANSFER', amount: '50', fromAccountId: ACC, toAccountId: ACC2, accountId: null, paid: true } };
    if (c.path === '/categories') return { data: { id: 'cat-1', name: 'Pets' } };
    return { data: {} };
  });

  const t = await s.call('recta_create_transfer', { fromAccountId: ACC, toAccountId: ACC2, amount: 50, date: '2026-12-02', externalId: 'tr-1' });
  assert.deepEqual(s.calls.at(-1), {
    method: 'POST', path: '/transactions/transfers', query: undefined,
    body: { fromAccountId: ACC, toAccountId: ACC2, amount: 50, date: '2026-12-02', clientId: uuidv5('tr-1') },
  });
  assert.equal(t.data.type, 'TRANSFER');

  await s.call('recta_delete_transaction', { transactionId: TX });
  assert.deepEqual([s.calls.at(-1)!.method, s.calls.at(-1)!.path], ['DELETE', `/transactions/${TX}`]);

  const c = await s.call('recta_create_category', { name: 'Pets', type: 'EXPENSE' });
  assert.deepEqual(s.calls.at(-1)!.body, { name: 'Pets', type: 'EXPENSE' });
  assert.equal(c.data.categoryName, 'CUSTOM:cat-1');

  s.calls.length = 0;
  const u = await s.call('recta_update_transactions', { updates: [{ transactionId: TX, paid: true, notes: null }] });
  assert.deepEqual(s.calls, [{ method: 'PATCH', path: `/transactions/${TX}`, query: undefined, body: { paid: true, notes: null } }]);
  assert.deepEqual(u.data, { updated: 1, failed: [] });
  await s.close();
});

test('API errors become tool errors and are logged without arguments', async () => {
  const s = await setup(['read'], () => { throw new ApiCallError('GET /accounts → 403: Forbidden', 403); });
  const r = await s.call('recta_list_accounts', { householdId: HH });
  assert.equal(r.isError, true);
  assert.equal(r.data, 'GET /accounts → 403: Forbidden');
  const line = s.logs.at(-1)!;
  assert.equal(line.mcpTool, 'recta_list_accounts');
  assert.equal(line.grantId, 'grant-1');
  assert.equal(line.ok, false);
  assert.equal(line.status, 403);
  assert.equal(typeof line.durationMs, 'number');
  assert.ok(!JSON.stringify(s.logs).includes(HH));
  await s.close();
});
