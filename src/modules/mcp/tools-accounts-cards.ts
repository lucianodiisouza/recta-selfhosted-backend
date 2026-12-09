import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { invoiceDueDate, invoicePeriod } from '../../shared/utils/calendar-range.js';
import { uuidv5 } from './uuidv5.js';
import {
  DESTRUCTIVE, RO, WRITE, canWrite, categoryHelp, isoDate, isoMonth, uuid, type ToolContext, type ToolFn,
} from './tool-kit.js';

/**
 * Accounts, credit cards (invoice, payment, limit allocation) and installment purchases.
 * Every id that goes into a REST path is checked with uuid() first.
 */

/** Creates something new on every call: a repeat without externalId duplicates it. */
const CREATE = { ...WRITE, idempotentHint: false };

/** Prisma Decimals arrive as strings in the JSON; null and undefined pass through. */
const num = (v: unknown) => (v === null || v === undefined ? v : Number(v));
const day = (v: unknown) => (v ? String(v).slice(0, 10) : v);

const CARD_SIGN = 'Em cartão (type CREDIT), balance positivo = dívida do cartão.';

/** Only the fields a model needs (no member ids, no internal markers). */
export function compactAccount(a: any) {
  if (!a || typeof a !== 'object') return a;
  const base = {
    id: a.id,
    householdId: a.householdId,
    name: a.name,
    type: a.type,
    balance: num(a.balance),
    currency: a.currency,
    isActive: a.isActive,
    excludeFromTotal: a.excludeFromTotal,
    color: a.color ?? undefined,
    icon: a.icon ?? undefined,
  };
  if (a.type === 'CREDIT') {
    return {
      ...base,
      creditLimit: num(a.creditLimit),
      totalLimit: num(a.totalLimit),
      availableLimit: num(a.availableLimit),
      closingDay: a.closingDay,
      dueDay: a.dueDay,
      bestDayOffset: a.bestDayOffset,
      linkedAccountId: a.linkedAccountId ?? undefined,
    };
  }
  return { ...base, availableBalance: num(a.availableBalance), allocatedBalance: num(a.allocatedBalance) };
}

const balanceOnly = (a: any) => (a ? { id: a.id, name: a.name, balance: num(a.balance), availableLimit: num(a.availableLimit) ?? undefined } : undefined);

const compactInvoiceItem = (t: any) => ({
  id: t.id,
  date: day(t.date),
  type: t.type,
  amount: num(t.amount),
  category: t.categoryName,
  description: t.description ?? undefined,
  paid: t.paid,
  installment: t.installmentNumber && t.totalInstallments ? `${t.installmentNumber}/${t.totalInstallments}` : undefined,
});

const compactPayment = (t: any) => ({
  id: t.id,
  date: day(t.date),
  amount: num(t.amount),
  sourceAccountId: t.accountId,
  description: t.description ?? undefined,
});

/** `date` + n months, clamped to the last day of a short month (31 Jan + 1 = 28/29 Feb). */
export function addMonthsIso(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const target = new Date(Date.UTC(y, m - 1 + n, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

/** Installment amounts rounded to cents; the leftover cents go on the first one (same rule as web and apps). */
export function splitInstallments(total: number, count: number): number[] {
  const round2 = (v: number) => Math.round(v * 100) / 100;
  const each = round2(total / count);
  const first = round2(total - each * (count - 1));
  return Array.from({ length: count }, (_, i) => (i === 0 ? first : each));
}

const today = () => new Date().toISOString().slice(0, 10);

export function registerAccountCardTools(tool: ToolFn, ctx: ToolContext): void {
  const { api } = ctx;

  const getAccount = async (accountId: string) => (await api('GET', `/accounts/${accountId}`)).data;

  // ---------------------------------------------------------------------------
  // Read tools
  // ---------------------------------------------------------------------------

  tool('recta_get_account', {
    description:
      'Detalhes de uma conta ou cartão: saldo, moeda, se está ativa; em cartão também limite, limite disponível, ' +
      'dia de fechamento e de vencimento. ' + CARD_SIGN,
    inputSchema: { accountId: uuid() },
    annotations: RO,
  }, async ({ accountId }) => compactAccount(await getAccount(accountId)));

  tool('recta_get_accounts_summary', {
    description:
      'Resumo das contas ativas da casa: quantidade e soma do saldo por tipo, e saldo total por moeda ' +
      '(sem as contas marcadas como fora do total). ' + CARD_SIGN,
    inputSchema: { householdId: uuid().optional() },
    annotations: RO,
  }, async ({ householdId }) => (await api('GET', '/accounts/summary', { query: { householdId } })).data);

  tool('recta_get_card_invoice', {
    description:
      'Fatura de um cartão num mês (YYYY-MM, o mês em que a fatura fecha): total, saldo anterior, compras, pagamentos, ' +
      'período, vencimento, status (OPEN, CLOSED, OVERDUE, PAID) e os lançamentos. Sem month, usa o mês atual.',
    inputSchema: {
      accountId: uuid().describe('Id do cartão (conta type CREDIT)'),
      month: isoMonth.optional(),
      householdId: uuid().optional(),
      maxItems: z.number().int().min(0).max(1000).default(200).describe('Máximo de lançamentos devolvidos'),
    },
    annotations: RO,
  }, async ({ accountId, month, householdId, maxItems }) => {
    const card = await getAccount(accountId);
    if (card?.type !== 'CREDIT') throw new Error('Esta conta não é um cartão de crédito.');
    const m = month ?? today().slice(0, 7);
    const hh = householdId ?? card.householdId;

    let invoice: any;
    let total = 0;
    const items: any[] = [];
    let cursor: string | undefined;
    do {
      const page = await api('GET', `/transactions/credit-cards/${accountId}/invoice/${m}`, {
        query: { householdId: hh, limit: 100, cursor },
      });
      invoice ??= page.data;
      total = page.pagination?.total ?? total;
      items.push(...(page.data?.invoiceTransactions || []));
      cursor = page.pagination?.hasMore ? page.pagination.nextCursor : undefined;
    } while (cursor && items.length < maxItems);

    const period = invoicePeriod(m, card.closingDay);
    const dueDate = invoiceDueDate(m, card.closingDay, card.dueDay)?.toISOString().slice(0, 10) ?? null;
    const lastDay = new Date(period.lt.getTime() - 86_400_000).toISOString().slice(0, 10);
    const now = today();
    const status = invoice?.isPaid
      ? 'PAID'
      : now <= lastDay
        ? 'OPEN'
        : dueDate && now > dueDate
          ? 'OVERDUE'
          : 'CLOSED';
    const shown = items.slice(0, maxItems);
    return {
      accountId,
      cardName: card.name,
      month: m,
      period: { start: period.gte.toISOString().slice(0, 10), end: lastDay },
      dueDate,
      status,
      total: num(invoice?.total),
      previousBalance: num(invoice?.previousBalance),
      currentExpenses: num(invoice?.currentExpenses),
      currentPayments: num(invoice?.currentPayments),
      payments: (invoice?.paymentTransactions || []).map(compactPayment),
      itemsCount: total || items.length,
      itemsShown: shown.length,
      items: shown.map(compactInvoiceItem),
    };
  });

  if (!canWrite(ctx)) return;

  // ---------------------------------------------------------------------------
  // Write tools (scope 'write')
  // ---------------------------------------------------------------------------

  tool('recta_create_account', {
    description:
      'Cria uma conta (CHECKING, SAVINGS, CASH, INVESTMENT) ou um cartão de crédito (CREDIT). balance é o saldo inicial; ' +
      'em cartão é a dívida atual (positiva). Cartão exige closingDay; dueDay, creditLimit e linkedAccountId ' +
      '(conta bancária que paga o cartão) são opcionais.',
    inputSchema: {
      householdId: uuid().optional(),
      name: z.string().min(1).max(100),
      type: z.enum(['CHECKING', 'SAVINGS', 'CREDIT', 'CASH', 'INVESTMENT']),
      balance: z.number().default(0),
      currency: z.string().length(3).default('BRL'),
      color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
      icon: z.string().max(50).optional(),
      excludeFromTotal: z.boolean().optional().describe('Deixa a conta fora do saldo total (ex.: reserva)'),
      creditLimit: z.number().positive().optional(),
      closingDay: z.number().int().min(1).max(31).optional(),
      dueDay: z.number().int().min(1).max(31).optional(),
      bestDayOffset: z.number().int().min(1).max(30).optional(),
      linkedAccountId: uuid().optional(),
    },
    annotations: CREATE,
  }, async (input) => {
    if (input.type === 'CREDIT' && input.closingDay === undefined) {
      throw new Error('Cartão de crédito precisa de closingDay (dia de fechamento da fatura).');
    }
    return compactAccount((await api('POST', '/accounts', { body: input })).data);
  });

  tool('recta_update_account', {
    description:
      'Edita uma conta ou cartão: nome, cor, ícone, fora do total, e em cartão limite, fechamento, vencimento, conta vinculada. ' +
      'isActive=false arquiva a conta (some das listas, mantém o histórico); true reativa. ' +
      'availableLimit (só cartão) acerta o limite disponível com o que o banco mostra, sem criar transação. ' +
      'Para mudar o saldo use recta_adjust_account_balance.',
    inputSchema: {
      accountId: uuid(),
      name: z.string().min(1).max(100).optional(),
      color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).nullable().optional(),
      icon: z.string().max(50).nullable().optional(),
      isActive: z.boolean().optional(),
      excludeFromTotal: z.boolean().optional(),
      creditLimit: z.number().positive().nullable().optional(),
      availableLimit: z.number().nonnegative().optional(),
      closingDay: z.number().int().min(1).max(31).optional(),
      dueDay: z.number().int().min(1).max(31).nullable().optional(),
      bestDayOffset: z.number().int().min(1).max(30).nullable().optional(),
      linkedAccountId: uuid().nullable().optional(),
    },
    annotations: WRITE,
  }, async ({ accountId, ...body }) => {
    if (Object.keys(body).length === 0) throw new Error('Nada para alterar.');
    return compactAccount((await api('PATCH', `/accounts/${accountId}`, { body })).data);
  });

  tool('recta_adjust_account_balance', {
    description:
      'Acerta o saldo de uma conta para newBalance criando um lançamento de ajuste pela diferença (receita ou despesa "outros"). ' +
      CARD_SIGN + ' Use quando o saldo do Recta não bate com o do banco.',
    inputSchema: {
      accountId: uuid(),
      newBalance: z.number(),
      reason: z.string().max(255).optional(),
      date: isoDate.optional().describe('Data do ajuste (padrão: hoje)'),
    },
    annotations: WRITE,
  }, async ({ accountId, ...body }) => {
    const r = (await api('POST', `/accounts/${accountId}/adjust-balance`, { body })).data || {};
    const adj = r.adjustment;
    return {
      account: compactAccount(r.account),
      adjustment: adj ? { id: adj.id, date: day(adj.date), amount: num(adj.amount), category: adj.categoryName } : null,
    };
  });

  tool('recta_delete_bank_account', {
    description:
      'Apaga de vez uma conta bancária ou um cartão cadastrado no Recta (não é a conta do usuário: essa não pode ser excluída por aqui). Sem deleteTransactions, as transações ficam sem conta; com true, são apagadas junto. ' +
      'Para só esconder, prefira recta_update_account isActive=false. Não tem volta: confirme com o usuário antes.',
    inputSchema: {
      accountId: uuid(),
      deleteTransactions: z.boolean().default(false),
    },
    annotations: DESTRUCTIVE,
  }, async ({ accountId, deleteTransactions }) => {
    const r = (await api('DELETE', `/accounts/${accountId}`, {
      query: deleteTransactions ? { deleteTransactions: true } : undefined,
    })).data || {};
    return { deleted: accountId, deletedTransactions: r.deletedTransactions ?? 0 };
  });

  tool('recta_pay_card_invoice', {
    description:
      'Paga a fatura de um cartão num mês a partir de uma conta bancária: tira o valor do saldo da conta, reduz a dívida do cartão ' +
      'e marca as compras da fatura como pagas. Sem amount, paga o total. Com externalId não paga duas vezes. ' +
      'Mexe em saldos: confirme valor e conta com o usuário antes.',
    inputSchema: {
      accountId: uuid().describe('Id do cartão'),
      sourceAccountId: uuid().describe('Conta bancária que paga'),
      month: isoMonth.describe('Mês da fatura (YYYY-MM)'),
      amount: z.number().positive().optional(),
      description: z.string().max(255).optional(),
      householdId: uuid().optional(),
      externalId: z.string().min(1).optional(),
    },
    annotations: CREATE,
  }, async ({ accountId, externalId, ...rest }) => {
    const r = (await api('POST', `/transactions/credit-cards/${accountId}/pay-invoice`, {
      body: { ...rest, ...(externalId ? { clientId: uuidv5(externalId) } : {}) },
    })).data || {};
    const p = r.paymentTransaction ?? r;
    return {
      payment: compactPayment(p),
      paidAmount: num(r.paidAmount ?? p.amount),
      invoiceTotal: num(r.invoiceTotal),
      card: balanceOnly(r.creditCardAccount),
      sourceAccount: balanceOnly(r.sourceAccount),
    };
  });

  tool('recta_undo_card_payment', {
    description:
      'Desfaz um pagamento de fatura: devolve o valor à conta que pagou, volta a dívida do cartão e desmarca as compras pagas por ele. ' +
      'transactionId é o id do pagamento (payments em recta_get_card_invoice). Confirme com o usuário antes.',
    inputSchema: {
      accountId: uuid().describe('Id do cartão'),
      transactionId: uuid().describe('Id da transação de pagamento'),
    },
    annotations: DESTRUCTIVE,
  }, async ({ accountId, transactionId }) => {
    const r = (await api('DELETE', `/transactions/credit-cards/${accountId}/undo-payment/${transactionId}`)).data || {};
    return { undone: transactionId, card: balanceOnly(r.creditCardAccount), sourceAccount: balanceOnly(r.sourceAccount) };
  });

  tool('recta_create_installment_purchase', {
    description:
      'Lança uma compra parcelada: divide totalAmount em parcelas mensais (centavos que sobram vão na 1a), a 1a na data da compra. ' +
      'Em cartão, cada parcela cai na fatura certa pelo dia de fechamento e já conta no limite. ' +
      'Em conta bancária, paid diz se as parcelas já saíram do saldo (padrão false). Com externalId não duplica.',
    inputSchema: {
      accountId: uuid(),
      categoryName: z.string().describe(categoryHelp),
      totalAmount: z.number().positive().describe('Valor total da compra'),
      installments: z.number().int().min(2).max(100),
      date: isoDate.describe('Data da compra'),
      description: z.string().max(255).optional(),
      notes: z.string().max(1000).optional(),
      paid: z.boolean().optional().describe('Só para conta bancária; em cartão é sempre true'),
      householdId: uuid().optional().describe('Padrão: a casa da conta'),
      externalId: z.string().min(1).optional(),
    },
    annotations: CREATE,
  }, async ({ accountId, categoryName, totalAmount, installments, date, description, notes, paid, householdId, externalId }) => {
    const account = await getAccount(accountId);
    const isCard = account?.type === 'CREDIT';
    const amounts = splitInstallments(totalAmount, installments);
    const installmentId = externalId ? uuidv5(externalId) : randomUUID();
    const rows = amounts.map((amount, i) => ({
      accountId,
      categoryName,
      amount,
      date: addMonthsIso(date, i),
      ...(description ? { description } : {}),
      ...(notes ? { notes } : {}),
      paid: isCard ? true : (paid ?? false),
      installmentId,
      installmentNumber: i + 1,
      totalInstallments: installments,
      ...(externalId ? { clientId: uuidv5(`${externalId}#${i + 1}`) } : {}),
    }));
    const r = (await api('POST', '/transactions/batch', {
      body: { householdId: householdId ?? account?.householdId, transactions: rows },
    })).data || {};
    return {
      created: r.count ?? 0,
      alreadyExisted: r.replayed ?? 0,
      installmentId,
      installments,
      firstInstallment: amounts[0],
      otherInstallments: amounts[1],
      firstDate: rows[0]!.date,
      lastDate: rows.at(-1)!.date,
      note: isCard ? 'No cartão o servidor ajusta as datas para cair uma parcela por fatura.' : undefined,
    };
  });

  tool('recta_delete_installments', {
    description:
      'Apaga as parcelas de uma compra parcelada a partir do id de qualquer parcela. scope=all apaga todas; ' +
      'subsequent apaga essa e as seguintes. Desfaz o efeito em saldos e limite. Não tem volta: confirme com o usuário antes.',
    inputSchema: {
      transactionId: uuid().describe('Id de uma das parcelas'),
      scope: z.enum(['all', 'subsequent']).default('all'),
    },
    annotations: DESTRUCTIVE,
  }, async ({ transactionId, scope }) => {
    const r = (await api('DELETE', `/transactions/${transactionId}/installments`, { query: { scope } })).data || {};
    return { deleted: r.count ?? 0, scope };
  });

  const allocation = (kind: 'allocations' | 'deallocations') => async (
    { externalId, ...rest }: { externalId?: string; [k: string]: unknown }
  ) => {
    const t = (await api('POST', `/transactions/${kind}`, {
      body: { ...rest, ...(externalId ? { clientId: uuidv5(externalId) } : {}) },
    })).data || {};
    return {
      id: t.id,
      date: day(t.date),
      amount: num(t.amount),
      accountId: t.accountId,
      creditCardId: t.relatedEntityId ?? rest.creditCardId,
      description: t.description ?? undefined,
    };
  };
  const allocationSchema = {
    householdId: uuid().optional(),
    accountId: uuid().describe('Conta bancária (não cartão)'),
    creditCardId: uuid(),
    amount: z.number().positive(),
    date: isoDate,
    description: z.string().max(255).optional(),
    externalId: z.string().min(1).optional(),
  };

  tool('recta_allocate_card_limit', {
    description:
      'Separa dinheiro de uma conta bancária como garantia de um cartão: o valor sai do saldo disponível da conta ' +
      '(continua no saldo total, como alocado) e aumenta o limite do cartão. Não é despesa nem pagamento de fatura.',
    inputSchema: allocationSchema,
    annotations: CREATE,
  }, allocation('allocations'));

  tool('recta_deallocate_card_limit', {
    description:
      'Desfaz uma garantia de cartão: devolve o valor alocado ao saldo disponível da conta bancária e reduz o limite do cartão.',
    inputSchema: allocationSchema,
    annotations: CREATE,
  }, allocation('deallocations'));
}
