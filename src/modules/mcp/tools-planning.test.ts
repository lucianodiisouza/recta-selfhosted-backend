import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpScope } from '../../shared/middleware/auth.middleware.js';
import type { ApiCallOptions, HttpMethod } from './api-client.js';
import { createMcpServer } from './server.js';
import { currentMonth } from './tool-kit.js';

interface Call { method: HttpMethod; path: string; query?: ApiCallOptions['query']; body?: any }

const HH = '11111111-1111-4111-8111-111111111111';
const ACC = '22222222-2222-4222-8222-222222222222';
const REC = '55555555-5555-4555-8555-555555555555';
const BUD = '66666666-6666-4666-8666-666666666666';
const BAD_ID = '../users/me';

async function setup(scopes: McpScope[], respond: (c: Call) => unknown = () => ({ data: {} })) {
  const calls: Call[] = [];
  const noop = () => undefined;
  const server = createMcpServer({
    api: async (method, path, opts = {}) => {
      const c = { method, path, query: opts.query, body: opts.body };
      calls.push(c);
      return respond(c);
    },
    scopes,
    log: { info: noop, warn: noop } as never,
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

const READ = [
  'recta_get_budget',
  'recta_get_month_plan',
  'recta_get_recurring',
  'recta_list_due_recurring',
  'recta_monthly_recap',
  'recta_recategorize_suggestions',
  'recta_recurring_projections',
  'recta_report_by_category',
  'recta_report_summary',
  'recta_spending_by_day',
];
const WRITE = [
  'recta_apply_month_plan',
  'recta_create_budget',
  'recta_create_recurring',
  'recta_delete_budget',
  'recta_delete_recurring',
  'recta_execute_recurring',
  'recta_set_plan_excluded_categories',
  'recta_update_budget',
  'recta_update_recurring',
];
const MINE = new Set([...READ, ...WRITE]);
const DESTRUCTIVE = ['recta_apply_month_plan', 'recta_delete_budget', 'recta_delete_recurring'];
const NOT_IDEMPOTENT = ['recta_create_budget', 'recta_create_recurring', 'recta_execute_recurring'];

const RECURRING = {
  id: REC, householdId: HH, accountId: ACC, account: { id: ACC, name: 'Nu', type: 'CHECKING' },
  categoryName: 'UTILITIES', amount: 120.5, description: 'Luz', frequency: 'MONTHLY',
  startDate: '2026-01-10T00:00:00.000Z', endDate: null, nextRunAt: '2026-12-10T00:00:00.000Z',
  lastRunDate: '2026-11-10T00:00:00.000Z', isActive: true, createdAt: 'x', updatedAt: 'y',
};
const COMPACT_RECURRING = {
  id: REC, description: 'Luz', categoryName: 'UTILITIES', amount: 120.5, frequency: 'MONTHLY',
  accountId: ACC, accountName: 'Nu', startDate: '2026-01-10', endDate: null, nextRunAt: '2026-12-10',
  lastRunDate: '2026-11-10', isActive: true,
};

test('planning tools: read scope has only the read tools, all read-only', async () => {
  const s = await setup(['read']);
  const { tools } = await s.client.listTools();
  const mine = tools.filter((t) => MINE.has(t.name));
  assert.deepEqual(mine.map((t) => t.name).sort(), READ);
  for (const t of mine) assert.equal(t.annotations?.readOnlyHint, true, t.name);
  await s.close();
});

test('planning tools: write scope adds the write tools with the right annotations', async () => {
  const s = await setup(['read', 'write']);
  const { tools } = await s.client.listTools();
  const mine = tools.filter((t) => MINE.has(t.name));
  assert.deepEqual(mine.map((t) => t.name).sort(), [...READ, ...WRITE].sort());
  const byName = new Map(mine.map((t) => [t.name, t]));
  for (const name of WRITE) {
    const a = byName.get(name)!.annotations!;
    assert.equal(a.readOnlyHint, false, name);
    assert.equal(a.destructiveHint, DESTRUCTIVE.includes(name), name);
    if (NOT_IDEMPOTENT.includes(name)) assert.equal(a.idempotentHint, false, name);
  }
  const text = JSON.stringify(mine);
  assert.ok(!text.includes('—'), 'no em-dash');
  await s.close();
});

test('report tools hit the right routes and keep outputs compact', async () => {
  const s = await setup(['read'], (c) => {
    if (c.path === '/transactions/summary') return { data: { income: 10, expenses: 4, balance: 6, transactionCount: 3 } };
    if (c.path === '/transactions/by-category') return { data: [{ categoryName: 'FOOD', categoryColor: '#fff', total: 4, count: 2 }] };
    if (c.path === '/transactions/monthly-recap') {
      return {
        data: {
          month: '2026-11', summary: { income: 1 }, comparison: { expenseChange: 5 },
          topCategory: { categoryName: 'FOOD', categoryDisplayName: 'Alimentação', total: 4, count: 2, color: '#fff' },
          largestExpense: { amount: 3, description: 'X', categoryName: 'Alimentação', date: '2026-11-03T00:00:00.000Z' },
          categoryBreakdown: [{ categoryName: 'FOOD', categoryDisplayName: 'Alimentação', total: 4, count: 2, color: '#fff' }],
        },
      };
    }
    if (c.path === '/transactions/heatmap') {
      return { data: { month: '2026-11', data: [{ day: 1, amount: 0 }, { day: 2, amount: 7.5 }], total: 7.5, daysInMonth: 30 } };
    }
    return { data: {} };
  });

  assert.deepEqual((await s.call('recta_report_summary', { month: '2026-11', householdId: HH })).data,
    { income: 10, expenses: 4, balance: 6, transactionCount: 3 });
  await s.call('recta_report_summary', { startDate: '2026-10-01', endDate: '2026-10-15' });
  await s.call('recta_report_summary', {});
  assert.deepEqual((await s.call('recta_report_by_category', { month: '2026-11' })).data,
    [{ categoryName: 'FOOD', total: 4, count: 2 }]);
  const recap = (await s.call('recta_monthly_recap', { month: '2026-11' })).data;
  assert.equal(recap.topCategory.color, undefined);
  assert.equal(recap.categoryBreakdown[0].color, undefined);
  assert.equal(recap.largestExpense.date, '2026-11-03');
  assert.deepEqual((await s.call('recta_spending_by_day', { month: '2026-11' })).data,
    { month: '2026-11', total: 7.5, days: [{ day: 2, amount: 7.5 }] });

  assert.deepEqual(s.calls.map((c) => [c.method, c.path, c.query]), [
    ['GET', '/transactions/summary', { householdId: HH, month: '2026-11', startDate: undefined, endDate: undefined }],
    ['GET', '/transactions/summary', { householdId: undefined, month: undefined, startDate: '2026-10-01', endDate: '2026-10-15' }],
    ['GET', '/transactions/summary', { householdId: undefined, month: currentMonth() }],
    ['GET', '/transactions/by-category', { householdId: undefined, month: '2026-11', startDate: undefined, endDate: undefined }],
    ['GET', '/transactions/monthly-recap', { householdId: undefined, month: '2026-11' }],
    ['GET', '/transactions/heatmap', { householdId: undefined, month: '2026-11' }],
  ]);
  await s.close();
});

test('recurring read tools hit the right routes', async () => {
  const s = await setup(['read'], (c) => {
    if (c.path === `/recurring-transactions/${REC}`) return { data: RECURRING };
    if (c.path === '/recurring-transactions/due') return { data: [RECURRING] };
    if (c.path === '/recurring-transactions/projections') {
      return {
        data: [1, 2, 3].map((i) => ({
          id: `${REC}:2026-12-1${i}`, projected: true, isNext: i === 1, recurringTransactionId: REC,
          date: `2026-12-1${i}`, type: 'EXPENSE', amount: 9, categoryName: 'FOOD', description: null,
          accountId: ACC, account: { id: ACC, name: 'Nu', type: 'CHECKING' }, frequency: 'DAILY',
        })),
      };
    }
    return { data: {} };
  });

  assert.deepEqual((await s.call('recta_get_recurring', { recurringId: REC })).data, COMPACT_RECURRING);
  assert.deepEqual((await s.call('recta_list_due_recurring', {})).data, [COMPACT_RECURRING]);
  const p = (await s.call('recta_recurring_projections', { from: '2026-12-01', to: '2026-12-31', maxItems: 2 })).data;
  assert.equal(p.count, 3);
  assert.equal(p.truncated, true);
  assert.deepEqual(p.occurrences[0], {
    recurringId: REC, date: '2026-12-11', type: 'EXPENSE', amount: 9, categoryName: 'FOOD', description: null,
    accountId: ACC, accountName: 'Nu', isNext: true,
  });
  assert.deepEqual(s.calls.map((c) => [c.method, c.path, c.query]), [
    ['GET', `/recurring-transactions/${REC}`, undefined],
    ['GET', '/recurring-transactions/due', { householdId: undefined }],
    ['GET', '/recurring-transactions/projections', { householdId: undefined, from: '2026-12-01', to: '2026-12-31' }],
  ]);
  await s.close();
});

test('budget and plan read tools hit the right routes', async () => {
  const s = await setup(['read'], (c) => {
    if (c.path === `/budgets/${BUD}`) {
      return { data: { id: BUD, householdId: HH, categoryName: 'FOOD', type: 'EXPENSE', monthlyLimit: 500, month: '2026-11-01T00:00:00.000Z', createdAt: 'x' } };
    }
    if (c.path === '/insights/plan') {
      return { data: { month: '2026-12', categories: [], customCategories: [{ id: 'c', name: 'Pets', type: 'EXPENSE', color: '#000', categoryName: 'CUSTOM:c' }] } };
    }
    if (c.path === '/insights/recategorize') {
      return { data: [{ transactionId: 't1', date: '2026-12-01', description: 'iFood', amount: 30, type: 'EXPENSE', from: 'OTHER_EXPENSES', suggested: 'RESTAURANT', source: 'history' }] };
    }
    return { data: {} };
  });

  assert.deepEqual((await s.call('recta_get_budget', { budgetId: BUD })).data,
    { id: BUD, categoryName: 'FOOD', type: 'EXPENSE', monthlyLimit: 500, month: '2026-11' });
  assert.deepEqual((await s.call('recta_get_month_plan', { month: '2026-12' })).data,
    { month: '2026-12', categories: [], customCategories: [{ categoryName: 'CUSTOM:c', name: 'Pets', type: 'EXPENSE' }] });
  await s.call('recta_get_month_plan', { householdId: HH });
  assert.deepEqual((await s.call('recta_recategorize_suggestions', {})).data, {
    count: 1,
    suggestions: [{ transactionId: 't1', date: '2026-12-01', description: 'iFood', amount: 30, from: 'OTHER_EXPENSES', suggested: 'RESTAURANT', source: 'history' }],
  });
  assert.deepEqual(s.calls.map((c) => [c.method, c.path, c.query]), [
    ['GET', `/budgets/${BUD}`, undefined],
    ['GET', '/insights/plan', { householdId: undefined, month: '2026-12' }],
    ['GET', '/insights/plan', { householdId: HH, month: currentMonth() }],
    ['GET', '/insights/recategorize', { householdId: undefined }],
  ]);
  await s.close();
});

test('recurring write tools send the right method, path and body', async () => {
  const s = await setup(['read', 'write'], (c) => {
    if (c.path.endsWith('/execute')) {
      return {
        data: {
          transaction: {
            id: 'tx', date: '2026-12-10T00:00:00.000Z', type: 'EXPENSE', amount: '120.5', categoryName: 'UTILITIES',
            description: 'Luz', accountId: ACC, paid: false, notes: 'Auto-generated from recurring transaction: x',
            account: { id: ACC, name: 'Nu', type: 'CHECKING' },
          },
          nextRunAt: '2027-01-10T00:00:00.000Z',
        },
      };
    }
    if (c.method === 'DELETE') return { data: { deleted: true } };
    return { data: RECURRING };
  });

  const created = await s.call('recta_create_recurring', {
    accountId: ACC, categoryName: 'UTILITIES', amount: 120.5, description: 'Luz', frequency: 'MONTHLY', startDate: '2026-12-10',
  });
  assert.deepEqual(created.data, COMPACT_RECURRING);
  await s.call('recta_update_recurring', { recurringId: REC, amount: 130, endDate: null, isActive: false });
  await s.call('recta_delete_recurring', { recurringId: REC });
  const ex = await s.call('recta_execute_recurring', { recurringId: REC });
  assert.deepEqual(ex.data, {
    transaction: { id: 'tx', date: '2026-12-10', type: 'EXPENSE', amount: 120.5, categoryName: 'UTILITIES', description: 'Luz', accountId: ACC, paid: false },
    nextRunAt: '2027-01-10',
  });
  await s.call('recta_execute_recurring', { recurringId: REC, date: '2026-12-05', paid: false });

  assert.deepEqual(s.calls, [
    {
      method: 'POST', path: '/recurring-transactions', query: undefined,
      body: { accountId: ACC, categoryName: 'UTILITIES', amount: 120.5, description: 'Luz', frequency: 'MONTHLY', startDate: '2026-12-10', isActive: true, nextRunAt: '2026-12-10' },
    },
    { method: 'PATCH', path: `/recurring-transactions/${REC}`, query: undefined, body: { amount: 130, endDate: null, isActive: false } },
    { method: 'DELETE', path: `/recurring-transactions/${REC}`, query: undefined, body: undefined },
    { method: 'POST', path: `/recurring-transactions/${REC}/execute`, query: undefined, body: {} },
    { method: 'POST', path: `/recurring-transactions/${REC}/execute`, query: undefined, body: { date: '2026-12-05', paid: false } },
  ]);
  await s.close();
});

test('budget and plan write tools send the right method, path and body', async () => {
  const s = await setup(['read', 'write'], (c) => {
    if (c.path === '/insights/plan/excluded') return { data: { excludedCategories: [c.body.categoryName] } };
    if (c.path === '/insights/plan/apply') return { data: { saved: 2 } };
    return { data: { id: BUD, categoryName: 'FOOD', type: 'EXPENSE', monthlyLimit: 500, month: '2026-12-01T00:00:00.000Z' } };
  });

  await s.call('recta_create_budget', { categoryName: 'FOOD', monthlyLimit: 500, month: '2026-12', householdId: HH });
  await s.call('recta_create_budget', { categoryName: 'GENERAL', type: 'INCOME', monthlyLimit: 9000 });
  await s.call('recta_update_budget', { budgetId: BUD, monthlyLimit: 600, month: '2027-01' });
  await s.call('recta_delete_budget', { budgetId: BUD });
  assert.deepEqual((await s.call('recta_apply_month_plan', {
    month: '2026-12', budgets: [{ categoryName: 'FOOD', monthlyLimit: 800 }, { categoryName: 'FUEL', monthlyLimit: 0 }],
  })).data, { saved: 2 });
  assert.deepEqual((await s.call('recta_set_plan_excluded_categories', { categoryNames: ['HOUSING', 'EDUCATION'], excluded: true })).data,
    { excludedCategories: ['EDUCATION'] });

  assert.deepEqual(s.calls, [
    { method: 'POST', path: '/budgets', query: undefined, body: { categoryName: 'FOOD', monthlyLimit: 500, householdId: HH, type: 'EXPENSE', month: '2026-12-01' } },
    { method: 'POST', path: '/budgets', query: undefined, body: { categoryName: 'GENERAL', type: 'INCOME', monthlyLimit: 9000, month: `${currentMonth()}-01` } },
    { method: 'PATCH', path: `/budgets/${BUD}`, query: undefined, body: { monthlyLimit: 600, month: '2027-01-15' } },
    { method: 'DELETE', path: `/budgets/${BUD}`, query: undefined, body: undefined },
    {
      method: 'POST', path: '/insights/plan/apply', query: undefined,
      body: { month: '2026-12', budgets: [{ categoryName: 'FOOD', monthlyLimit: 800 }, { categoryName: 'FUEL', monthlyLimit: 0 }] },
    },
    { method: 'PUT', path: '/insights/plan/excluded', query: undefined, body: { householdId: undefined, categoryName: 'HOUSING', excluded: true } },
    { method: 'PUT', path: '/insights/plan/excluded', query: undefined, body: { householdId: undefined, categoryName: 'EDUCATION', excluded: true } },
  ]);
  await s.close();
});

test('path ids must be UUIDs: path injection never reaches the API', async () => {
  const s = await setup(['read', 'write']);
  const attempts: [string, Record<string, unknown>][] = [
    ['recta_get_recurring', { recurringId: BAD_ID }],
    ['recta_update_recurring', { recurringId: BAD_ID, amount: 1 }],
    ['recta_delete_recurring', { recurringId: BAD_ID }],
    ['recta_execute_recurring', { recurringId: BAD_ID }],
    ['recta_get_budget', { budgetId: BAD_ID }],
    ['recta_update_budget', { budgetId: BAD_ID, monthlyLimit: 1 }],
    ['recta_delete_budget', { budgetId: BAD_ID }],
    ['recta_create_recurring', { accountId: BAD_ID, categoryName: 'FOOD', amount: 1, frequency: 'MONTHLY', startDate: '2026-12-01' }],
    ['recta_update_recurring', { recurringId: REC, accountId: BAD_ID }],
  ];
  for (const [name, args] of attempts) {
    const r = await s.call(name, args);
    assert.equal(r.isError, true, name);
  }
  // Bad months and dates are rejected too.
  assert.equal((await s.call('recta_report_summary', { month: '2026-13' })).isError, true);
  assert.equal((await s.call('recta_recurring_projections', { from: '2026/12/01', to: '2026-12-31' })).isError, true);
  assert.equal((await s.call('recta_execute_recurring', { recurringId: REC, date: '../x' })).isError, true);
  assert.equal(s.calls.length, 0);
  await s.close();
});
