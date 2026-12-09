import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpScope } from '../../shared/middleware/auth.middleware.js';
import { isRouteBlockedForMcp, MCP_BLOCKED_ROUTES } from '../../shared/auth/mcp-access-policy.js';
import type { ApiCallOptions, HttpMethod } from './api-client.js';
import { createMcpServer } from './server.js';

interface Call { method: HttpMethod; path: string; query?: ApiCallOptions['query']; body?: any }

const HH = '11111111-1111-4111-8111-111111111111';
const GOAL = '22222222-2222-4222-8222-222222222222';
const CAT = '33333333-3333-4333-8333-333333333333';
const TX = '44444444-4444-4444-8444-444444444444';
const SPLIT = '55555555-5555-4555-8555-555555555555';
const N1 = '66666666-6666-4666-8666-666666666666';
const N2 = '77777777-7777-4777-8777-777777777777';
const ACC = '88888888-8888-4888-8888-888888888888';

const READ_TOOLS = [
  'recta_get_category',
  'recta_get_household',
  'recta_get_referral_code',
  'recta_get_savings_goal',
  'recta_list_household_members',
  'recta_list_notifications',
  'recta_list_splits',
];
const WRITE_TOOLS = [
  'recta_add_to_savings_goal',
  'recta_create_savings_goal',
  'recta_delete_category',
  'recta_delete_savings_goal',
  'recta_mark_notifications_read',
  'recta_mark_split_paid',
  'recta_update_category',
  'recta_update_preferences',
  'recta_update_savings_goal',
];
const DESTRUCTIVE_TOOLS = ['recta_delete_category', 'recta_delete_savings_goal'];

const goal = { id: GOAL, name: 'Viagem', targetAmount: 1000, currentAmount: '250', targetDate: '2027-06-01T00:00:00.000Z', accountId: null, householdId: HH, createdAt: 'x' };
const split = (userId: string, email: string, name: string) => ({
  id: SPLIT, transactionId: TX, userId, amount: '25.5', paid: false, paidAt: null, user: { id: userId, email, displayName: name },
});

function respond(c: Call): unknown {
  if (c.path.startsWith('/savings-goals')) return c.method === 'DELETE' ? { data: { deleted: true } } : { data: goal };
  if (c.path === `/categories/FOOD`) return { data: { id: 'FOOD', name: 'Alimentação', type: 'EXPENSE', color: '#f00', icon: null, isSystem: true } };
  if (c.path.startsWith('/categories/')) return c.method === 'DELETE' ? { success: true } : { data: { id: CAT, householdId: HH, name: 'Pets', type: 'EXPENSE', color: null, icon: null, isSystem: false } };
  if (c.path.endsWith('/splits')) return { data: [split('u-me', 'me@x.com', 'Eu'), split('u-other', 'other@x.com', 'Ana')] };
  if (c.path.startsWith('/transactions/splits/')) return { data: { ...split('u-me', 'me@x.com', 'Eu'), paid: true, paidAt: '2026-12-09T00:00:00.000Z', transaction: { id: TX, householdId: HH } } };
  if (c.path === `/households/${HH}/members`) {
    return { data: [{ id: 'm1', householdId: HH, userId: 'u-other', role: 'OWNER', allowPersonalAccountAccess: true, sharedAccountIds: [ACC], createdAt: '2025-01-01', user: { id: 'u-other', email: 'other@x.com', displayName: 'Ana', createdAt: 'x' } }] };
  }
  if (c.path === `/households/${HH}`) return { data: { id: HH, name: 'Casa', planExcludedCategories: [], createdAt: '2025-01-01', _count: { members: 2, accounts: 3, transactions: 40 } } };
  if (c.path === '/notifications') {
    return { data: [{ id: N1, type: 'BUDGET_ALERT', status: 'UNREAD', title: 'T', message: 'M', metadata: { secret: 1 }, deepLink: '/x', createdAt: 'c' }], pagination: { hasMore: true, nextCursor: N1 } };
  }
  if (c.path === '/notifications/unread/count') return { data: { count: 3 } };
  if (c.path === '/notifications/read-all') return { data: { count: 3 } };
  if (c.path === '/users/me/referral-code') return { data: { referralCode: 'ABC', referralCount: 2 } };
  if (c.path === '/users/me/preferences') return { data: { id: 'u', email: 'me@x.com', firebaseUid: 'f', theme: 'dark', baseCurrency: 'USD', locale: 'en-US', country: 'US' } };
  return { data: {} };
}

async function setup(scopes: McpScope[]) {
  const calls: Call[] = [];
  const log = { info: () => {}, warn: () => {} };
  const server: McpServer = createMcpServer({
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

const last = (calls: Call[]) => {
  const c = calls.at(-1)!;
  return [c.method, c.path, c.query, c.body];
};

test('goals-more: read scope has the read tools and none of the write tools', async () => {
  const s = await setup(['read']);
  const { tools } = await s.client.listTools();
  const names = new Set(tools.map((t) => t.name));
  for (const n of READ_TOOLS) {
    assert.ok(names.has(n), n);
    assert.equal(tools.find((t) => t.name === n)!.annotations?.readOnlyHint, true, n);
  }
  for (const n of WRITE_TOOLS) assert.ok(!names.has(n), n);
  await s.close();
});

test('goals-more: write scope adds the write tools with the right annotations', async () => {
  const s = await setup(['read', 'write']);
  const { tools } = await s.client.listTools();
  const byName = new Map(tools.map((t) => [t.name, t]));
  for (const n of WRITE_TOOLS) {
    const t = byName.get(n);
    assert.ok(t, n);
    assert.equal(t.annotations?.readOnlyHint, false, n);
    assert.equal(t.annotations?.destructiveHint, DESTRUCTIVE_TOOLS.includes(n), n);
    assert.ok(DESTRUCTIVE_TOOLS.includes(n) ? t.description!.includes('confirme') : true, n);
  }
  assert.equal(byName.get('recta_add_to_savings_goal')!.annotations?.idempotentHint, false);
  assert.equal(byName.get('recta_create_savings_goal')!.annotations?.idempotentHint, false);
  const mine = tools.filter((t) => READ_TOOLS.includes(t.name) || WRITE_TOOLS.includes(t.name));
  assert.ok(!JSON.stringify(mine).includes('—'));
  await s.close();
});

test('goals-more: read tools hit the right routes with compact outputs', async () => {
  const s = await setup(['read']);

  let r = await s.call('recta_get_savings_goal', { goalId: GOAL });
  assert.deepEqual(last(s.calls), ['GET', `/savings-goals/${GOAL}`, undefined, undefined]);
  assert.deepEqual(r.data, {
    id: GOAL, name: 'Viagem', targetAmount: 1000, currentAmount: 250, remaining: 750, percentage: 25,
    isCompleted: false, targetDate: '2027-06-01', accountId: null, householdId: HH,
  });

  r = await s.call('recta_get_category', { categoryId: 'FOOD' });
  assert.deepEqual(last(s.calls), ['GET', '/categories/FOOD', undefined, undefined]);
  assert.equal(r.data.categoryName, 'FOOD');
  r = await s.call('recta_get_category', { categoryId: CAT });
  assert.deepEqual(last(s.calls), ['GET', `/categories/${CAT}`, undefined, undefined]);
  assert.equal(r.data.categoryName, `CUSTOM:${CAT}`);

  r = await s.call('recta_list_splits', { transactionId: TX, householdId: HH });
  assert.deepEqual(last(s.calls), ['GET', `/transactions/${TX}/splits`, { householdId: HH }, undefined]);
  assert.deepEqual(r.data[1], { id: SPLIT, transactionId: TX, userId: 'u-other', member: 'Ana', amount: 25.5, paid: false, paidAt: null });
  assert.ok(!JSON.stringify(r.data).includes('@'));

  r = await s.call('recta_get_household', { householdId: HH });
  assert.deepEqual(last(s.calls), ['GET', `/households/${HH}`, undefined, undefined]);
  assert.deepEqual(r.data, { id: HH, name: 'Casa', createdAt: '2025-01-01', members: 2, accounts: 3, transactions: 40 });

  r = await s.call('recta_list_household_members', { householdId: HH });
  assert.deepEqual(last(s.calls), ['GET', `/households/${HH}/members`, undefined, undefined]);
  assert.deepEqual(r.data, [{ userId: 'u-other', displayName: 'Ana', role: 'OWNER', since: '2025-01-01' }]);
  assert.ok(!JSON.stringify(r.data).includes('@'));

  s.calls.length = 0;
  r = await s.call('recta_list_notifications', { status: 'UNREAD', limit: 5 });
  assert.deepEqual(s.calls.map((c) => [c.method, c.path, c.query]), [
    ['GET', '/notifications', { status: 'UNREAD', type: undefined, limit: 5, cursor: undefined }],
    ['GET', '/notifications/unread/count', undefined],
  ]);
  assert.deepEqual(r.data, {
    unreadCount: 3,
    notifications: [{ id: N1, type: 'BUDGET_ALERT', status: 'UNREAD', title: 'T', message: 'M', createdAt: 'c' }],
    nextCursor: N1,
  });

  r = await s.call('recta_get_referral_code');
  assert.deepEqual(last(s.calls), ['GET', '/users/me/referral-code', undefined, undefined]);
  assert.deepEqual(r.data, { referralCode: 'ABC', referralCount: 2 });
  await s.close();
});

test('goals-more: write tools hit the right routes', async () => {
  const s = await setup(['read', 'write']);

  let r = await s.call('recta_create_savings_goal', { name: 'Viagem', targetAmount: 1000, targetDate: '2027-06-01', accountId: ACC });
  assert.deepEqual(last(s.calls), ['POST', '/savings-goals', undefined, { name: 'Viagem', targetAmount: 1000, targetDate: '2027-06-01', accountId: ACC }]);
  assert.equal(r.data.id, GOAL);

  await s.call('recta_update_savings_goal', { goalId: GOAL, targetDate: null, name: 'Europa' });
  assert.deepEqual(last(s.calls), ['PATCH', `/savings-goals/${GOAL}`, undefined, { targetDate: null, name: 'Europa' }]);

  r = await s.call('recta_add_to_savings_goal', { goalId: GOAL, amount: 50 });
  assert.deepEqual(last(s.calls), ['POST', `/savings-goals/${GOAL}/add`, undefined, { amount: 50 }]);
  assert.equal(r.data.currentAmount, 250);

  r = await s.call('recta_delete_savings_goal', { goalId: GOAL });
  assert.deepEqual(last(s.calls), ['DELETE', `/savings-goals/${GOAL}`, undefined, undefined]);
  assert.deepEqual(r.data, { deleted: GOAL });

  r = await s.call('recta_update_category', { categoryId: CAT, name: 'Pets', color: null });
  assert.deepEqual(last(s.calls), ['PATCH', `/categories/${CAT}`, undefined, { name: 'Pets', color: null }]);
  assert.equal(r.data.categoryName, `CUSTOM:${CAT}`);

  await s.call('recta_delete_category', { categoryId: CAT });
  assert.deepEqual(last(s.calls), ['DELETE', `/categories/${CAT}`, undefined, undefined]);

  r = await s.call('recta_mark_split_paid', { splitId: SPLIT });
  assert.deepEqual(last(s.calls), ['PATCH', `/transactions/splits/${SPLIT}`, undefined, { paid: true }]);
  assert.equal(r.data.paid, true);
  assert.ok(!JSON.stringify(r.data).includes('@'));
  await s.call('recta_mark_split_paid', { splitId: SPLIT, paid: false });
  assert.deepEqual(s.calls.at(-1)!.body, { paid: false });

  s.calls.length = 0;
  r = await s.call('recta_mark_notifications_read', { notificationIds: [N1, N2] });
  assert.deepEqual(s.calls.map((c) => [c.method, c.path, c.body]), [
    ['POST', `/notifications/${N1}/read`, undefined],
    ['POST', `/notifications/${N2}/read`, undefined],
  ]);
  assert.deepEqual(r.data, { markedRead: 2 });
  r = await s.call('recta_mark_notifications_read', { all: true });
  assert.deepEqual(last(s.calls), ['POST', '/notifications/read-all', undefined, undefined]);
  assert.deepEqual(r.data, { markedRead: 3 });
  s.calls.length = 0;
  r = await s.call('recta_mark_notifications_read', {});
  assert.equal(r.isError, true);
  assert.equal(s.calls.length, 0);

  r = await s.call('recta_update_preferences', { theme: 'dark', baseCurrency: 'USD', locale: 'en-US', country: 'US' });
  assert.deepEqual(last(s.calls), ['PUT', '/users/me/preferences', undefined, { theme: 'dark', baseCurrency: 'USD', locale: 'en-US', country: 'US' }]);
  assert.deepEqual(r.data, { theme: 'dark', baseCurrency: 'USD', locale: 'en-US', country: 'US' });
  await s.close();
});

test('goals-more: update_preferences sends only whitelisted fields', async () => {
  const s = await setup(['read', 'write']);
  await s.call('recta_update_preferences', {
    baseCurrency: 'EUR', displayName: 'x', onboardingCompleted: false, dashboardPreferences: { widgets: [] }, email: 'a@b.c',
  });
  assert.deepEqual(s.calls.at(-1)!.body, { baseCurrency: 'EUR' });
  s.calls.length = 0;
  assert.equal((await s.call('recta_update_preferences', {})).isError, true);
  assert.equal((await s.call('recta_update_preferences', { baseCurrency: 'brl' })).isError, true);
  assert.equal((await s.call('recta_update_preferences', { locale: '../x' })).isError, true);
  assert.equal(s.calls.length, 0);
  await s.close();
});

test('goals-more: ids that are not UUIDs never reach the API', async () => {
  const s = await setup(['read', 'write']);
  const bad = '../users/me';
  const cases: [string, Record<string, unknown>][] = [
    ['recta_get_savings_goal', { goalId: bad }],
    ['recta_get_category', { categoryId: bad }],
    ['recta_get_category', { categoryId: 'CUSTOM:' + CAT }],
    ['recta_list_splits', { transactionId: bad }],
    ['recta_get_household', { householdId: bad }],
    ['recta_list_household_members', { householdId: bad }],
    ['recta_list_notifications', { cursor: bad }],
    ['recta_update_savings_goal', { goalId: bad, name: 'x' }],
    ['recta_add_to_savings_goal', { goalId: bad, amount: 1 }],
    ['recta_delete_savings_goal', { goalId: bad }],
    ['recta_update_category', { categoryId: bad, name: 'x' }],
    ['recta_update_category', { categoryId: 'FOOD', name: 'x' }],
    ['recta_delete_category', { categoryId: bad }],
    ['recta_mark_split_paid', { splitId: bad }],
    ['recta_mark_notifications_read', { notificationIds: [bad] }],
  ];
  for (const [name, args] of cases) {
    const r = await s.call(name, args);
    assert.equal(r.isError, true, `${name} ${JSON.stringify(args)}`);
  }
  assert.equal(s.calls.length, 0);
  await s.close();
});

test('goals-more: no tool path matches the MCP blocklist', async () => {
  const s = await setup(['read', 'write']);
  // Exercise every tool, both branches where they differ.
  await s.call('recta_get_savings_goal', { goalId: GOAL });
  await s.call('recta_get_category', { categoryId: CAT });
  await s.call('recta_get_category', { categoryId: 'FOOD' });
  await s.call('recta_list_splits', { transactionId: TX });
  await s.call('recta_get_household', { householdId: HH });
  await s.call('recta_list_household_members', { householdId: HH });
  await s.call('recta_list_notifications', {});
  await s.call('recta_get_referral_code');
  await s.call('recta_create_savings_goal', { name: 'x', targetAmount: 1 });
  await s.call('recta_update_savings_goal', { goalId: GOAL, name: 'x' });
  await s.call('recta_add_to_savings_goal', { goalId: GOAL, amount: 1 });
  await s.call('recta_delete_savings_goal', { goalId: GOAL });
  await s.call('recta_update_category', { categoryId: CAT, name: 'x' });
  await s.call('recta_delete_category', { categoryId: CAT });
  await s.call('recta_mark_split_paid', { splitId: SPLIT });
  await s.call('recta_mark_notifications_read', { notificationIds: [N1] });
  await s.call('recta_mark_notifications_read', { all: true });
  await s.call('recta_update_preferences', { theme: 'light' });
  assert.ok(s.calls.length >= 19);

  // Concrete path -> the blocked route pattern it would hit (if any), then the policy's own matcher.
  const toRegex = (pattern: string) => new RegExp('^' + pattern.replace(/:[A-Za-z]+/g, '[^/]+') + '$');
  for (const c of s.calls) {
    const pattern = MCP_BLOCKED_ROUTES.find((r) => toRegex(r.url).test(c.path))?.url ?? c.path;
    assert.equal(isRouteBlockedForMcp(c.method, pattern), false, `${c.method} ${c.path}`);
  }
  // Sanity: the check would catch a blocked call.
  const p = MCP_BLOCKED_ROUTES.find((r) => toRegex(r.url).test(`/households/${HH}/invites`))!.url;
  assert.equal(isRouteBlockedForMcp('GET', p), true);
  await s.close();
});
