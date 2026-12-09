import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  projectCash,
  horizonEnd,
  suggestBudgets,
  spendingKind,
  descriptionKey,
  descriptionKeys,
  keywordCategory,
  looksLikeBetting,
  projectCategory,
  roundPlan,
  type CashEvent,
} from './health-math.js';

const ev = (date: string, amount: number, extra: Partial<CashEvent> = {}): CashEvent => ({
  date,
  dueDate: date,
  amount,
  kind: amount > 0 ? 'income' : 'bill',
  label: '',
  overdue: false,
  ...extra,
});

test('free to spend is the lowest projected balance, not the end balance', () => {
  // 1000 today, rent 800 on the 10th, salary 3000 on the 15th, school 500 on the 20th.
  const p = projectCash(1000, [ev('2026-12-10', -800), ev('2026-12-15', 3000), ev('2026-12-20', -500)], '2026-12-07', '2026-12-31');
  assert.equal(p.endBalance, 2700);
  assert.equal(p.lowest.balance, 200);
  assert.equal(p.lowest.date, '2026-12-10');
  assert.equal(p.freeToSpend, 200);
  assert.equal(p.daysLeft, 25);
  assert.equal(p.perDay, 8);
  assert.equal(p.committed, 1300);
  assert.equal(p.expectedIncome, 3000);
  assert.equal(p.firstNegativeDay, null);
});

test('overdue bills hit today and a negative dip is reported', () => {
  const p = projectCash(500, [ev('2026-11-20', -700, { overdue: true }), ev('2026-12-15', 3000)], '2026-12-07', '2026-12-31');
  assert.equal(p.timeline[0]!.outflow, 700);
  assert.equal(p.firstNegativeDay, '2026-12-07');
  assert.equal(p.freeToSpend, 0);
  assert.equal(p.lowest.balance, -200);
  assert.deepEqual(p.afterNextIncome, { date: '2026-12-15', freeToSpend: 2800, daysLeft: 17, perDay: 164.71 });
});

test('income and bills on the same day net out', () => {
  const p = projectCash(100, [ev('2026-12-10', 1000), ev('2026-12-10', -500)], '2026-12-07', '2026-12-31');
  assert.equal(p.firstNegativeDay, null);
  assert.equal(p.freeToSpend, 100);
  assert.equal(p.afterNextIncome?.freeToSpend, 600);
  assert.equal(p.afterNextIncome?.daysLeft, 22);
});

test('events after the horizon are ignored', () => {
  const p = projectCash(100, [ev('2027-01-05', -1000)], '2026-12-07', '2026-12-31');
  assert.equal(p.freeToSpend, 100);
});

test('horizon: end of month, or next month when the month is almost over', () => {
  assert.equal(horizonEnd('2026-12-07'), '2026-12-31');
  assert.equal(horizonEnd('2026-12-25'), '2026-12-31');
  assert.equal(horizonEnd('2026-12-26'), '2027-01-31');
  assert.equal(horizonEnd('2026-02-25'), '2026-03-31');
});

test('spending kind', () => {
  assert.equal(spendingKind('HOUSING', false, [0, 0, 0]), 'fixed');
  assert.equal(spendingKind('RESTAURANT', true, [100, 400, 50], 150), 'fixed');
  assert.equal(spendingKind('OTHER_EXPENSES', true, [6000, 9500, 12000], 750), 'lifestyle');
  assert.equal(spendingKind('GROCERIES', false, [100, 400, 50]), 'essential');
  assert.equal(spendingKind('RESTAURANT', false, [100, 400, 50]), 'lifestyle');
  assert.equal(spendingKind('CUSTOM:x', false, [1000, 1010, 995]), 'fixed');
});

test('budget suggestions come from real spending and fit the income', () => {
  const history = [
    { categoryName: 'HOUSING', monthlyTotals: [3700, 3700, 3700], hasRecurring: true, recurringMonthly: 3716 },
    { categoryName: 'GROCERIES', monthlyTotals: [7000, 8000, 8400], hasRecurring: false, recurringMonthly: 0 },
    { categoryName: 'RESTAURANT', monthlyTotals: [2000, 4000, 4371], hasRecurring: false, recurringMonthly: 0 },
  ];
  const roomy = suggestBudgets(history, 30000);
  const byCat = Object.fromEntries(roomy.categories.map((c) => [c.categoryName, c]));
  assert.equal(byCat.HOUSING!.suggested, 3750);
  assert.equal(byCat.HOUSING!.basis, 'recurring');
  assert.equal(byCat.GROCERIES!.suggested, 7800);
  assert.equal(byCat.RESTAURANT!.suggested, roundPlan(((2000 + 4000 + 4371) / 3) * 0.9));
  assert.equal(roomy.gap, 0);

  const tight = suggestBudgets(history, 13000);
  const r = tight.categories.find((c) => c.categoryName === 'RESTAURANT')!;
  assert.equal(r.basis, 'fit_income');
  assert.ok(r.suggested >= roundPlan(r.average * 0.5));
  assert.ok(tight.total <= roomy.total);
});

test('category projection by pace', () => {
  assert.equal(projectCategory(1000, 'lifestyle', 1500, 10, 30), 3000);
  assert.equal(projectCategory(1000, 'fixed', 1500, 10, 30), 1500);
  assert.equal(projectCategory(100, 'lifestyle', 1500, 3, 30), 1500);
  // A single big payment is not a pace.
  assert.equal(projectCategory(1131, 'lifestyle', 800, 7, 31, 1), 1131);
});

test('description key ignores payment wording, digits and accents', () => {
  assert.equal(descriptionKey('Compra no débito - MASTERCHEFF 123 Ltda'), 'mastercheff');
  assert.equal(descriptionKey('Pix enviado para João Silva'), 'joao silva');
  assert.equal(descriptionKey(descriptionKey('PIX ENVIADO JOÃO SILVA')), 'joao silva');
  assert.equal(descriptionKey(null), '');
  assert.equal(descriptionKey('Compra no débito - MEP*MASTERCHEFF BURGUE'), 'mastercheff burgue');
  assert.deepEqual(descriptionKeys('Compra no débito - MEP*MASTERCHEFF BURGUE'), ['mastercheff burgue', 'mastercheff']);
  assert.deepEqual(descriptionKeys('Pix enviado - Bia'), []);
});

test('keyword categories and betting', () => {
  assert.equal(keywordCategory('IFOOD *RESTAURANTE', false), 'FOOD');
  assert.equal(keywordCategory('Mercado Livre', false), 'ONLINE_SHOPPING');
  assert.equal(keywordCategory('Drogasil 123', false), 'PHARMACY');
  assert.equal(keywordCategory('Salario ACME', true), 'SALARY');
  assert.equal(keywordCategory('Salario ACME', false), null);
  assert.ok(looksLikeBetting('PIX BETANO LTDA'));
  assert.ok(!looksLikeBetting('Betoneira aluguel'));
});
