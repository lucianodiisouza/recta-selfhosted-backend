import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  allocationBalanceUpdate,
  applyBalanceFieldsUpdate,
  applyNormalTransactionChange,
  balanceInvariantDrift,
  calculateBalanceChange,
  creditCardAvailableLimit,
  creditCardDebt,
  limitAdjustmentForAvailable,
  deallocationBalanceUpdate,
  invoicePaymentChanges,
  paidBalanceChange,
  paymentTracksSettledPurchases,
  planTransactionUpdateBalanceChanges,
  totalLimitAfterAllocation,
  totalLimitAfterDeallocation,
  transferBalanceUpdates,
  undoInvoicePaymentChanges,
  type AccountBalances,
  type BalanceFieldsUpdate,
  type TransactionBalanceSide,
} from './balance-math.js';

// ============================================================================
// In-memory ledger driven only by the pure functions (what the services do per account)
// ============================================================================

interface Account extends AccountBalances {
  type: string;
  legacyBalance: number;
}

type Ledger = Record<string, Account>;

function account(type: string, balance = 0, allocated = 0): Account {
  return {
    type,
    legacyBalance: balance,
    totalBalance: balance,
    availableBalance: balance - allocated,
    allocatedBalance: allocated,
  };
}

function clone(ledger: Ledger): Ledger {
  return structuredClone(ledger);
}

/** updateBalanceForNormalTransaction */
function applyNormal(ledger: Ledger, accountId: string, change: number) {
  const a = ledger[accountId];
  const next = applyNormalTransactionChange(a, change);
  a.availableBalance = next.availableBalance;
  a.allocatedBalance = next.allocatedBalance;
  a.totalBalance = next.totalBalance;
  a.legacyBalance += next.legacyBalanceChange;
}

/** updateAccountBalances */
function applyFields(ledger: Ledger, accountId: string, update: BalanceFieldsUpdate) {
  const a = ledger[accountId];
  const next = applyBalanceFieldsUpdate(accountId, a, update);
  a.availableBalance = next.availableBalance;
  a.allocatedBalance = next.allocatedBalance;
  a.totalBalance = next.totalBalance;
  a.legacyBalance += next.legacyBalanceChange;
}

/** Flat increment of balance/total/available (invoice payment and undo). */
function applyFlat(ledger: Ledger, accountId: string, change: number) {
  const a = ledger[accountId];
  a.legacyBalance += change;
  a.totalBalance += change;
  a.availableBalance += change;
}

interface Tx {
  accountId: string | null;
  type: 'INCOME' | 'EXPENSE';
  amount: number;
  paid: boolean;
}

function side(ledger: Ledger, t: Tx): TransactionBalanceSide {
  return { ...t, accountType: t.accountId ? ledger[t.accountId]?.type ?? null : null };
}

/** createTransaction: only a paid transaction moves its account. */
function createTx(ledger: Ledger, t: Tx) {
  if (!t.accountId) return;
  const change = paidBalanceChange(t.amount, t.type === 'INCOME', t.paid, ledger[t.accountId].type);
  if (change !== 0) applyNormal(ledger, t.accountId, change);
}

/** updateTransaction */
function updateTx(ledger: Ledger, before: Tx, after: Tx) {
  for (const { accountId, change } of planTransactionUpdateBalanceChanges(side(ledger, before), side(ledger, after))) {
    applyNormal(ledger, accountId, change);
  }
}

/** deleteTransaction: reverse a paid transaction's effect. */
function deleteTx(ledger: Ledger, t: Tx) {
  if (!t.paid || !t.accountId) return;
  applyNormal(ledger, t.accountId, -calculateBalanceChange(t.amount, t.type === 'INCOME', ledger[t.accountId].type));
}

function assertSameBalances(actual: Ledger, expected: Ledger, message?: string) {
  for (const id of Object.keys(expected)) {
    for (const field of ['legacyBalance', 'totalBalance', 'availableBalance', 'allocatedBalance'] as const) {
      assert.ok(
        Math.abs(actual[id][field] - expected[id][field]) < 1e-9,
        `${message ?? ''} ${id}.${field}: ${actual[id][field]} != ${expected[id][field]}`
      );
    }
  }
}

function assertInvariant(ledger: Ledger) {
  for (const [id, a] of Object.entries(ledger)) {
    assert.ok(Math.abs(balanceInvariantDrift(a)) < 1e-9, `${id}: total != available + allocated`);
  }
}

const baseLedger = (): Ledger => ({
  bank: account('CHECKING', 1000),
  savings: account('SAVINGS', 5000, 500),
  card: account('CREDIT', 0),
});

// ============================================================================
// Sign convention
// ============================================================================

test('bank accounts: income adds, expense subtracts', () => {
  assert.equal(calculateBalanceChange(100, true, 'CHECKING'), 100);
  assert.equal(calculateBalanceChange(100, false, 'CHECKING'), -100);
  for (const type of ['SAVINGS', 'CASH', 'INVESTMENT']) {
    assert.equal(calculateBalanceChange(40, true, type), 40);
    assert.equal(calculateBalanceChange(40, false, type), -40);
  }
});

test('credit card: balance is debt (positive); a purchase increases it, a credit decreases it', () => {
  assert.equal(calculateBalanceChange(100, false, 'CREDIT'), 100);
  assert.equal(calculateBalanceChange(100, true, 'CREDIT'), -100);
});

test('pending transactions move nothing', () => {
  assert.equal(paidBalanceChange(100, false, false, 'CHECKING'), 0);
  assert.equal(paidBalanceChange(100, true, false, 'CREDIT'), 0);
  assert.equal(paidBalanceChange(100, false, true, 'CHECKING'), -100);
});

// ============================================================================
// Create / delete
// ============================================================================

test('paid expense and income on a bank account', () => {
  const l = baseLedger();
  createTx(l, { accountId: 'bank', type: 'EXPENSE', amount: 150, paid: true });
  assert.equal(l.bank.totalBalance, 850);
  assert.equal(l.bank.availableBalance, 850);
  assert.equal(l.bank.legacyBalance, 850);
  createTx(l, { accountId: 'bank', type: 'INCOME', amount: 2000, paid: true });
  assert.equal(l.bank.totalBalance, 2850);
  assertInvariant(l);
});

test('a normal transaction never touches the allocated part', () => {
  const l = baseLedger();
  createTx(l, { accountId: 'savings', type: 'EXPENSE', amount: 300, paid: true });
  assert.equal(l.savings.allocatedBalance, 500);
  assert.equal(l.savings.availableBalance, 4200);
  assert.equal(l.savings.totalBalance, 4700);
  assertInvariant(l);
});

test('a pending transaction leaves balances untouched until paid', () => {
  const l = baseLedger();
  const before = clone(l);
  createTx(l, { accountId: 'bank', type: 'EXPENSE', amount: 150, paid: false });
  assertSameBalances(l, before);
});

test('card purchase raises the debt; delete restores it', () => {
  const l = baseLedger();
  const purchase: Tx = { accountId: 'card', type: 'EXPENSE', amount: 320, paid: true };
  createTx(l, purchase);
  assert.equal(l.card.legacyBalance, 320);
  assert.equal(l.card.totalBalance, 320);
  deleteTx(l, purchase);
  assertSameBalances(l, baseLedger());
});

test('delete reverts exactly what create applied, for every type/paid/account', () => {
  for (const accountId of ['bank', 'savings', 'card']) {
    for (const type of ['INCOME', 'EXPENSE'] as const) {
      for (const paid of [true, false]) {
        const l = baseLedger();
        const t: Tx = { accountId, type, amount: 123.45, paid };
        createTx(l, t);
        deleteTx(l, t);
        assertSameBalances(l, baseLedger(), `${accountId}/${type}/${paid}`);
      }
    }
  }
});

// ============================================================================
// Update: every before/after combination ends where a fresh create of `after` would
// ============================================================================

const ACCOUNTS = ['bank', 'savings', 'card'];
const TYPES = ['INCOME', 'EXPENSE'] as const;
const AMOUNTS = [100, 250.5];

function allTxs(): Tx[] {
  const out: Tx[] = [];
  for (const accountId of ACCOUNTS)
    for (const type of TYPES)
      for (const amount of AMOUNTS)
        for (const paid of [true, false]) out.push({ accountId, type, amount, paid });
  return out;
}

test('update = delete(before) + create(after) for every combination of type, paid, account and amount', () => {
  const txs = allTxs();
  let combos = 0;
  for (const before of txs) {
    for (const after of txs) {
      const viaUpdate = baseLedger();
      createTx(viaUpdate, before);
      updateTx(viaUpdate, before, after);

      const expected = baseLedger();
      createTx(expected, after);

      assertSameBalances(viaUpdate, expected, `${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
      assertInvariant(viaUpdate);
      combos++;
    }
  }
  assert.equal(combos, 24 * 24);
});

test('toggling paid applies then reverses the effect', () => {
  const l = baseLedger();
  const pending: Tx = { accountId: 'bank', type: 'EXPENSE', amount: 80, paid: false };
  const paid: Tx = { ...pending, paid: true };
  createTx(l, pending);
  updateTx(l, pending, paid);
  assert.equal(l.bank.totalBalance, 920);
  updateTx(l, paid, pending);
  assertSameBalances(l, baseLedger());
});

test('editing only the amount applies the difference', () => {
  const l = baseLedger();
  const t: Tx = { accountId: 'bank', type: 'EXPENSE', amount: 100, paid: true };
  createTx(l, t);
  const plan = planTransactionUpdateBalanceChanges(side(l, t), side(l, { ...t, amount: 130 }));
  assert.deepEqual(plan, [{ accountId: 'bank', change: -30 }]);
  const noop = planTransactionUpdateBalanceChanges(side(l, t), side(l, { ...t }));
  assert.deepEqual(noop, []);
});

test('moving a paid expense from the bank to the card reverses one and charges the other', () => {
  const l = baseLedger();
  const t: Tx = { accountId: 'bank', type: 'EXPENSE', amount: 60, paid: true };
  createTx(l, t);
  updateTx(l, t, { ...t, accountId: 'card' });
  assert.equal(l.bank.totalBalance, 1000);
  assert.equal(l.card.totalBalance, 60);
});

test('flipping expense to income on the same account swings by twice the amount', () => {
  const l = baseLedger();
  const t: Tx = { accountId: 'bank', type: 'EXPENSE', amount: 50, paid: true };
  createTx(l, t);
  assert.equal(l.bank.totalBalance, 950);
  updateTx(l, t, { ...t, type: 'INCOME' });
  assert.equal(l.bank.totalBalance, 1050);
});

test('a transaction whose account was deleted changes no balance when edited', () => {
  const orphan: TransactionBalanceSide = { accountId: null, accountType: null, type: 'EXPENSE', amount: 10, paid: true };
  assert.deepEqual(planTransactionUpdateBalanceChanges(orphan, { ...orphan, amount: 20 }), []);
  assert.deepEqual(planTransactionUpdateBalanceChanges(orphan, { ...orphan, paid: false }), []);
});

// ============================================================================
// Transfers, allocations
// ============================================================================

test('transfer moves total and available on both sides and conserves the household total', () => {
  const l = baseLedger();
  const sumBefore = l.bank.totalBalance + l.savings.totalBalance;
  const legs = transferBalanceUpdates(400);
  applyFields(l, 'bank', legs.from);
  applyFields(l, 'savings', legs.to);
  assert.equal(l.bank.totalBalance, 600);
  assert.equal(l.bank.availableBalance, 600);
  assert.equal(l.savings.totalBalance, 5400);
  assert.equal(l.savings.availableBalance, 4900);
  assert.equal(l.bank.legacyBalance, 600);
  assert.equal(l.savings.legacyBalance, 5400);
  assert.equal(l.bank.totalBalance + l.savings.totalBalance, sumBefore);
  assertInvariant(l);
});

test('reversing a transfer (delete) restores both accounts', () => {
  const l = baseLedger();
  const legs = transferBalanceUpdates(400);
  applyFields(l, 'bank', legs.from);
  applyFields(l, 'savings', legs.to);
  const back = transferBalanceUpdates(400);
  applyFields(l, 'savings', back.from);
  applyFields(l, 'bank', back.to);
  assertSameBalances(l, baseLedger());
});

test('a transfer cannot overdraw available', () => {
  const l = baseLedger();
  assert.throws(() => applyFields(l, 'bank', transferBalanceUpdates(1000.01).from), /Insufficient available balance/);
  // the allocated part of savings (500) is not spendable
  assert.throws(() => applyFields(l, 'savings', transferBalanceUpdates(4600).from), /Insufficient available balance/);
});

test('allocation shifts available to allocated without changing total or the legacy balance', () => {
  const l = baseLedger();
  applyFields(l, 'bank', allocationBalanceUpdate(300));
  assert.equal(l.bank.availableBalance, 700);
  assert.equal(l.bank.allocatedBalance, 300);
  assert.equal(l.bank.totalBalance, 1000);
  assert.equal(l.bank.legacyBalance, 1000);
  assertInvariant(l);
  applyFields(l, 'bank', deallocationBalanceUpdate(300));
  assertSameBalances(l, baseLedger());
});

test('allocation and deallocation respect what is available/allocated', () => {
  const l = baseLedger();
  assert.throws(() => applyFields(l, 'bank', allocationBalanceUpdate(1000.01)), /Insufficient available balance/);
  assert.throws(() => applyFields(l, 'savings', deallocationBalanceUpdate(500.01)), /Allocated balance cannot be negative/);
});

test('an account already below zero can receive money that does not bring it back to zero (fdbk #133)', () => {
  const overdraft = { totalBalance: -1500, availableBalance: -1500, allocatedBalance: 0 };
  const { from, to } = transferBalanceUpdates(500);
  const next = applyBalanceFieldsUpdate('checking', overdraft, to);
  assert.equal(next.availableBalance, -1000);
  assert.equal(next.totalBalance, -1000);
  assert.throws(() => applyBalanceFieldsUpdate('checking', overdraft, from), /Insufficient available balance/);
  assert.throws(() => applyBalanceFieldsUpdate('checking', overdraft, allocationBalanceUpdate(10)), /Insufficient available balance/);
});

test('an update with a frozen total (0) still moves the legacy balance by the available change', () => {
  const next = applyBalanceFieldsUpdate('a', { totalBalance: 100, availableBalance: 100, allocatedBalance: 0 }, {
    totalBalanceChange: 0,
    availableBalanceChange: -30,
  });
  assert.equal(next.totalBalance, 100);
  assert.equal(next.legacyBalanceChange, -30);
});

// ============================================================================
// Credit card limit
// ============================================================================

test('available limit = limit - debt', () => {
  assert.equal(creditCardAvailableLimit({ balance: 1200, totalLimit: 5000, creditLimit: 5000, unpaid: [] }), 3800);
});

test('total limit (credit limit + guarantees) wins over credit limit; falls back when unset or zero', () => {
  assert.equal(creditCardAvailableLimit({ balance: 0, totalLimit: 6000, creditLimit: 5000, unpaid: [] }), 6000);
  assert.equal(creditCardAvailableLimit({ balance: 0, totalLimit: null, creditLimit: 5000, unpaid: [] }), 5000);
  assert.equal(creditCardAvailableLimit({ balance: 0, totalLimit: 0, creditLimit: 5000, unpaid: [] }), 5000);
  assert.equal(creditCardAvailableLimit({ balance: 0, totalLimit: null, creditLimit: null, unpaid: [] }), 0);
});

test('pending purchases consume the limit, pending credits give it back', () => {
  const unpaid = [
    { type: 'EXPENSE', amount: 300 },
    { type: 'EXPENSE', amount: 200 },
    { type: 'INCOME', amount: 50 },
    { type: 'TRANSFER', amount: 999 }, // ignored
  ];
  assert.equal(creditCardDebt(1000, unpaid), 1450);
  assert.equal(creditCardAvailableLimit({ balance: 1000, totalLimit: 5000, creditLimit: null, unpaid }), 3550);
});

test('a negative card balance (overpaid) is not negative debt, and the available limit never exceeds the limit or goes below zero', () => {
  assert.equal(creditCardDebt(-200, []), 0);
  assert.equal(creditCardAvailableLimit({ balance: -200, totalLimit: 5000, creditLimit: null, unpaid: [] }), 5000);
  assert.equal(creditCardAvailableLimit({ balance: 7000, totalLimit: 5000, creditLimit: null, unpaid: [] }), 0);
  assert.equal(creditCardDebt(0, [{ type: 'INCOME', amount: 100 }]), 0);
});

test('the limit adjustment only moves the available limit (fdbk #108)', () => {
  const unpaid = [{ type: 'EXPENSE', amount: 300 }];
  // No adjustment (or a missing one) keeps the old formula.
  assert.equal(creditCardAvailableLimit({ balance: 1000, totalLimit: 5000, creditLimit: null, unpaid, limitAdjustment: 0 }), 3700);
  assert.equal(creditCardAvailableLimit({ balance: 1000, totalLimit: 5000, creditLimit: null, unpaid, limitAdjustment: null }), 3700);
  // Positive: purchases from before Recta still use the limit at the bank.
  assert.equal(creditCardAvailableLimit({ balance: 1000, totalLimit: 5000, creditLimit: null, unpaid, limitAdjustment: 1200.5 }), 2499.5);
  // Negative: Recta has more debt than the bank.
  assert.equal(creditCardAvailableLimit({ balance: 1000, totalLimit: 5000, creditLimit: null, unpaid, limitAdjustment: -200 }), 3900);
  // Debt is untouched by the adjustment.
  assert.equal(creditCardDebt(1000, unpaid), 1300);
  // Clamped to [0, limit].
  assert.equal(creditCardAvailableLimit({ balance: 1000, totalLimit: 5000, creditLimit: null, unpaid, limitAdjustment: 9000 }), 0);
  assert.equal(creditCardAvailableLimit({ balance: 0, totalLimit: 5000, creditLimit: null, unpaid: [], limitAdjustment: -500 }), 5000);
  // Cents stay exact.
  assert.equal(creditCardAvailableLimit({ balance: 0.1, totalLimit: 0.3, creditLimit: null, unpaid: [], limitAdjustment: 0.1 }), 0.1);
});

test('the adjustment for a target available limit round-trips through the formula (fdbk #108)', () => {
  const unpaid = [{ type: 'EXPENSE', amount: 19.99 }];
  const debt = creditCardDebt(812.37, unpaid);
  for (const target of [0, 0.1, 1234.56, 3500 - debt, 3500]) {
    const limitAdjustment = limitAdjustmentForAvailable({ limit: 3500, debt, availableLimit: target });
    assert.equal(
      creditCardAvailableLimit({ balance: 812.37, totalLimit: 3500, creditLimit: 3000, unpaid, limitAdjustment }),
      target
    );
  }
  assert.equal(limitAdjustmentForAvailable({ limit: 5000, debt: 1000, availableLimit: 3000 }), 1000);
  assert.equal(limitAdjustmentForAvailable({ limit: 5000, debt: 1000, availableLimit: 4500 }), -500);
  assert.equal(limitAdjustmentForAvailable({ limit: 5000, debt: 1000, availableLimit: 4000 }), 0);
});

test('allocating a guarantee raises the card limit; deallocating lowers it, never below zero', () => {
  assert.equal(totalLimitAfterAllocation(null, 5000, 300), 5300);
  assert.equal(totalLimitAfterAllocation(5300, 5000, 200), 5500);
  assert.equal(totalLimitAfterDeallocation(5500, 500), 5000);
  assert.equal(totalLimitAfterDeallocation(100, 500), 0);
  assert.equal(totalLimitAfterDeallocation(null, 500), 0);
});

test('a card purchase consumes available limit by its amount, delete gives it back', () => {
  const l = baseLedger();
  const limitOf = () => creditCardAvailableLimit({ balance: l.card.legacyBalance, totalLimit: 5000, creditLimit: 5000, unpaid: [] });
  assert.equal(limitOf(), 5000);
  const purchase: Tx = { accountId: 'card', type: 'EXPENSE', amount: 700, paid: true };
  createTx(l, purchase);
  assert.equal(limitOf(), 4300);
  deleteTx(l, purchase);
  assert.equal(limitOf(), 5000);
});

// ============================================================================
// Invoice payment and undo
// ============================================================================

test('paying the invoice reduces the bank balance and the card debt by the amount; undo restores both', () => {
  const l = baseLedger();
  createTx(l, { accountId: 'card', type: 'EXPENSE', amount: 900, paid: true });
  const limitOf = () => creditCardAvailableLimit({ balance: l.card.legacyBalance, totalLimit: 5000, creditLimit: null, unpaid: [] });
  const beforePayment = clone(l);
  assert.equal(limitOf(), 4100);

  const pay = invoicePaymentChanges(600);
  applyFlat(l, 'bank', pay.sourceAccount);
  applyFlat(l, 'card', pay.creditCard);
  assert.equal(l.bank.totalBalance, 400);
  assert.equal(l.bank.availableBalance, 400);
  assert.equal(l.card.legacyBalance, 300);
  assert.equal(l.card.totalBalance, 300);
  assert.equal(limitOf(), 4700);
  assertInvariant(l);

  const undo = undoInvoicePaymentChanges(600);
  applyFlat(l, 'card', undo.creditCard);
  applyFlat(l, 'bank', undo.sourceAccount);
  assertSameBalances(l, beforePayment);
  assert.equal(limitOf(), 4100);
});

test('payment and undo are exact opposites', () => {
  for (const amount of [0.01, 1, 123.45, 10000]) {
    const pay = invoicePaymentChanges(amount);
    const undo = undoInvoicePaymentChanges(amount);
    assert.equal(pay.sourceAccount + undo.sourceAccount, 0);
    assert.equal(pay.creditCard + undo.creditCard, 0);
    assert.ok(pay.sourceAccount < 0 && pay.creditCard < 0);
  }
});

test('only payments that carry their own id track the purchases they settled', () => {
  assert.equal(paymentTracksSettledPurchases({ id: 'p1', settledByPaymentId: 'p1' }), true);
  assert.equal(paymentTracksSettledPurchases({ id: 'p1', settledByPaymentId: null }), false);
  assert.equal(paymentTracksSettledPurchases({ id: 'p1', settledByPaymentId: 'p2' }), false);
});
