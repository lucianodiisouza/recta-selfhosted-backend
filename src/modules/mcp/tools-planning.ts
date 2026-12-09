import { z } from 'zod';
import {
  DESTRUCTIVE, RO, WRITE, canWrite, categoryHelp, currentMonth, isoDate, isoMonth, uuid,
  type ToolContext, type ToolFn,
} from './tool-kit.js';

/**
 * Reports, recurring transactions, budgets and the month plan. Every tool goes through the REST
 * API; ids that end up in a path are validated as UUIDs first.
 *
 * Not exposed: POST /insights/import/preview. recta_match_statement already covers statement
 * import and also reports the lines that match a still unpaid occurrence (pendingMatches), which
 * the preview does not; the preview echoes every row back, which is a lot of output for a model.
 * GET /budgets (raw list of every month) is also left out: recta_list_budgets with month gives the
 * budget ids of any month, with spending.
 */

const day = (d: unknown) => (d ? String(d).slice(0, 10) : null);
const num = (n: unknown) => (n === null || n === undefined ? n : Number(n));

const FREQUENCIES = ['DAILY', 'WEEKLY', 'BIWEEKLY', 'MONTHLY', 'YEARLY'] as const;

const compactRecurring = (r: any) => ({
  id: r.id,
  description: r.description ?? null,
  categoryName: r.categoryName,
  amount: num(r.amount),
  frequency: r.frequency,
  accountId: r.accountId,
  accountName: r.account?.name,
  startDate: day(r.startDate),
  endDate: day(r.endDate),
  nextRunAt: day(r.nextRunAt),
  lastRunDate: day(r.lastRunDate),
  isActive: r.isActive,
});

const compactBudget = (b: any) => ({
  id: b.id,
  categoryName: b.categoryName,
  type: b.type,
  monthlyLimit: num(b.monthlyLimit),
  month: b.month ? String(b.month).slice(0, 7) : null,
});

const withoutColors = <T extends Record<string, unknown>>(c: T) => {
  const { color: _c, categoryColor: _cc, ...rest } = c as Record<string, unknown>;
  return rest;
};

export function registerPlanningTools(tool: ToolFn, ctx: ToolContext): void {
  const { api } = ctx;
  const householdId = z.string().uuid().optional();

  // ---------------------------------------------------------------------------
  // Reports (read)
  // ---------------------------------------------------------------------------

  const periodHelp =
    'Período: month (YYYY-MM) ou startDate/endDate (YYYY-MM-DD, inclusivos). Sem nada, usa o mês atual. ' +
    'Compras no cartão contam na data da compra; pagamento de fatura e transferências não contam.';

  const period = (month?: string, startDate?: string, endDate?: string) =>
    month || startDate || endDate ? { month, startDate, endDate } : { month: currentMonth() };

  tool('recta_report_summary', {
    description: 'Total de receitas, despesas e saldo (receitas menos despesas) de um período. ' + periodHelp,
    inputSchema: { householdId, month: isoMonth.optional(), startDate: isoDate.optional(), endDate: isoDate.optional() },
    annotations: RO,
  }, async ({ householdId, month, startDate, endDate }) => {
    const d = (await api('GET', '/transactions/summary', { query: { householdId, ...period(month, startDate, endDate) } })).data || {};
    return { income: num(d.income), expenses: num(d.expenses), balance: num(d.balance), transactionCount: d.transactionCount };
  });

  tool('recta_report_by_category', {
    description: 'Gastos por categoria de despesa num período, do maior para o menor. ' + periodHelp,
    inputSchema: { householdId, month: isoMonth.optional(), startDate: isoDate.optional(), endDate: isoDate.optional() },
    annotations: RO,
  }, async ({ householdId, month, startDate, endDate }) => {
    const rows: any[] = (await api('GET', '/transactions/by-category', { query: { householdId, ...period(month, startDate, endDate) } })).data || [];
    return rows.map((r) => ({ categoryName: r.categoryName, total: num(r.total), count: r.count }));
  });

  tool('recta_monthly_recap', {
    description:
      'Retrospectiva do mês: receitas, despesas, saldo, variação em % contra o mês anterior, categoria que mais pesou, ' +
      'maior despesa e as 5 maiores categorias. Sem month, usa o mês atual.',
    inputSchema: { householdId, month: isoMonth.optional() },
    annotations: RO,
  }, async ({ householdId, month }) => {
    const d = (await api('GET', '/transactions/monthly-recap', { query: { householdId, month: month ?? currentMonth() } })).data || {};
    return {
      month: d.month,
      summary: d.summary,
      comparison: d.comparison,
      topCategory: d.topCategory ? withoutColors(d.topCategory) : null,
      largestExpense: d.largestExpense ? { ...d.largestExpense, date: day(d.largestExpense.date) } : null,
      categoryBreakdown: (d.categoryBreakdown || []).map(withoutColors),
    };
  });

  tool('recta_spending_by_day', {
    description: 'Gasto total de cada dia do mês (só os dias com gasto) e o total do mês. Sem month, usa o mês atual.',
    inputSchema: { householdId, month: isoMonth.optional() },
    annotations: RO,
  }, async ({ householdId, month }) => {
    const d = (await api('GET', '/transactions/heatmap', { query: { householdId, month: month ?? currentMonth() } })).data || {};
    const days = ((d.data || []) as { day: number; amount: number }[]).filter((x) => Number(x.amount) > 0);
    return { month: d.month, total: num(d.total), days: days.map((x) => ({ day: x.day, amount: num(x.amount) })) };
  });

  // ---------------------------------------------------------------------------
  // Recurring transactions (read)
  // ---------------------------------------------------------------------------

  tool('recta_get_recurring', {
    description: 'Detalhes de uma recorrência pelo id (valor, frequência, conta, próxima data, se está ativa).',
    inputSchema: { recurringId: uuid() },
    annotations: RO,
  }, async ({ recurringId }) => compactRecurring((await api('GET', `/recurring-transactions/${recurringId}`)).data || {}));

  tool('recta_list_due_recurring', {
    description:
      'Recorrências ativas vencidas ou que vencem hoje (próxima data até hoje) e que ainda não viraram lançamento. ' +
      'Para lançar uma delas, use recta_execute_recurring.',
    inputSchema: { householdId },
    annotations: RO,
  }, async ({ householdId }) => {
    const rows: any[] = (await api('GET', '/recurring-transactions/due', { query: { householdId } })).data || [];
    return rows.map(compactRecurring);
  });

  tool('recta_recurring_projections', {
    description:
      'Próximas ocorrências previstas das recorrências ativas entre from e to (até 400 dias), como o job diário vai lançá-las. ' +
      'Só previsão: nada é criado e nenhum saldo muda. isNext marca a ocorrência que recta_execute_recurring lançaria.',
    inputSchema: {
      householdId,
      from: isoDate,
      to: isoDate,
      maxItems: z.number().int().min(1).max(2000).default(300),
    },
    annotations: RO,
  }, async ({ householdId, from, to, maxItems }) => {
    const rows: any[] = (await api('GET', '/recurring-transactions/projections', { query: { householdId, from, to } })).data || [];
    return {
      count: rows.length,
      truncated: rows.length > maxItems,
      occurrences: rows.slice(0, maxItems).map((r) => ({
        recurringId: r.recurringTransactionId,
        date: r.date,
        type: r.type,
        amount: num(r.amount),
        categoryName: r.categoryName,
        description: r.description ?? null,
        accountId: r.accountId,
        accountName: r.account?.name,
        isNext: r.isNext,
      })),
    };
  });

  // ---------------------------------------------------------------------------
  // Budgets and month plan (read)
  // ---------------------------------------------------------------------------

  tool('recta_get_budget', {
    description: 'Um orçamento pelo id (categoria, tipo, limite mensal, mês). Gasto e saldo do mês vêm em recta_list_budgets.',
    inputSchema: { budgetId: uuid() },
    annotations: RO,
  }, async ({ budgetId }) => compactBudget((await api('GET', `/budgets/${budgetId}`)).data || {}));

  tool('recta_get_month_plan', {
    description:
      'Plano realista do mês: orçamento sugerido por categoria a partir dos últimos 3 meses e das recorrências, ' +
      'renda com que dá para contar, quanto sobra, contas atrasadas e um ritmo para quitá-las, e as categorias fora do plano. ' +
      'Só leitura; para salvar as sugestões como orçamentos, use recta_apply_month_plan. Sem month, usa o mês atual.',
    inputSchema: { householdId, month: isoMonth.optional() },
    annotations: RO,
  }, async ({ householdId, month }) => {
    const d = (await api('GET', '/insights/plan', { query: { householdId, month: month ?? currentMonth() } })).data || {};
    const { customCategories, ...rest } = d;
    return {
      ...rest,
      customCategories: ((customCategories || []) as any[]).map((c) => ({ categoryName: c.categoryName, name: c.name, type: c.type })),
    };
  });

  tool('recta_recategorize_suggestions', {
    description:
      'Transações dos últimos 90 dias em "Outras despesas"/"Outras receitas" para as quais o histórico (ou palavras-chave) sugere uma categoria. ' +
      'Só sugere: para aplicar, use recta_update_transactions com categoryName = suggested, depois de mostrar ao usuário.',
    inputSchema: { householdId, maxItems: z.number().int().min(1).max(1000).default(200) },
    annotations: RO,
  }, async ({ householdId, maxItems }) => {
    const rows: any[] = (await api('GET', '/insights/recategorize', { query: { householdId } })).data || [];
    return {
      count: rows.length,
      suggestions: rows.slice(0, maxItems).map((r) => ({
        transactionId: r.transactionId,
        date: day(r.date),
        description: r.description,
        amount: num(r.amount),
        from: r.from,
        suggested: r.suggested,
        source: r.source,
      })),
    };
  });

  if (!canWrite(ctx)) return;

  // ---------------------------------------------------------------------------
  // Recurring transactions (write)
  // ---------------------------------------------------------------------------

  const NOT_IDEMPOTENT = { ...WRITE, idempotentHint: false };

  tool('recta_create_recurring', {
    description:
      'Cria uma recorrência (conta fixa, assinatura, salário). É só a regra: o lançamento real é criado pelo job diário na data. ' +
      'Exceção: ativa com nextRunAt até hoje e startDate até hoje lança a ocorrência de hoje na hora ' +
      '(pendente em conta bancária, paga no cartão, consumindo limite). Valor sempre positivo; o tipo vem da categoria. ' +
      'Repetir a chamada cria outra recorrência.',
    inputSchema: {
      householdId,
      accountId: uuid(),
      categoryName: z.string().min(1).describe(categoryHelp),
      amount: z.number().positive(),
      description: z.string().max(255).optional(),
      frequency: z.enum(FREQUENCIES),
      startDate: isoDate,
      nextRunAt: isoDate.optional().describe('Próxima data de lançamento. Padrão: startDate.'),
      endDate: isoDate.optional(),
      isActive: z.boolean().default(true),
    },
    annotations: NOT_IDEMPOTENT,
  }, async ({ nextRunAt, ...input }) =>
    compactRecurring((await api('POST', '/recurring-transactions', { body: { ...input, nextRunAt: nextRunAt ?? input.startDate } })).data || {}));

  tool('recta_update_recurring', {
    description:
      'Edita uma recorrência (valor, categoria, conta, descrição, frequência, datas, pausar/reativar com isActive). ' +
      'Muda só a regra; lançamentos já criados ficam como estão. endDate null remove o fim. ' +
      'Se ficar ativa com nextRunAt até hoje, a ocorrência de hoje é lançada na hora.',
    inputSchema: {
      recurringId: uuid(),
      accountId: uuid().optional(),
      categoryName: z.string().min(1).optional().describe(categoryHelp),
      amount: z.number().positive().optional(),
      description: z.string().max(255).optional(),
      frequency: z.enum(FREQUENCIES).optional(),
      startDate: isoDate.optional(),
      endDate: isoDate.nullable().optional(),
      nextRunAt: isoDate.optional(),
      isActive: z.boolean().optional(),
    },
    annotations: WRITE,
  }, async ({ recurringId, ...body }) =>
    compactRecurring((await api('PATCH', `/recurring-transactions/${recurringId}`, { body })).data || {}));

  tool('recta_delete_recurring', {
    description:
      'Apaga uma recorrência: para de gerar lançamentos futuros. Os lançamentos já criados continuam. ' +
      'Não tem volta (para só pausar, use recta_update_recurring isActive=false): confirme com o usuário antes.',
    inputSchema: { recurringId: uuid() },
    annotations: DESTRUCTIVE,
  }, async ({ recurringId }) => {
    await api('DELETE', `/recurring-transactions/${recurringId}`);
    return { deleted: recurringId };
  });

  tool('recta_execute_recurring', {
    description:
      'Lança agora a próxima ocorrência de uma recorrência ativa: cria a transação real (data padrão = nextRunAt) e avança nextRunAt um período. ' +
      'Sem paid, nasce pendente (não mexe no saldo); paid=true já mexe no saldo. No cartão, consome limite de qualquer jeito. ' +
      'Cada chamada cria mais um lançamento: confira antes com recta_list_due_recurring ou recta_list_transactions para não duplicar.',
    inputSchema: {
      recurringId: uuid(),
      date: isoDate.optional().describe('Data do lançamento. Padrão: a próxima data da recorrência.'),
      paid: z.boolean().optional(),
    },
    annotations: NOT_IDEMPOTENT,
  }, async ({ recurringId, date, paid }) => {
    // The route parses the body as an object: always send one.
    const body: { date?: string; paid?: boolean } = {};
    if (date) body.date = date;
    if (paid !== undefined) body.paid = paid;
    const d = (await api('POST', `/recurring-transactions/${recurringId}/execute`, { body })).data || {};
    const t = d.transaction || {};
    return {
      transaction: {
        id: t.id,
        date: day(t.date),
        type: t.type,
        amount: num(t.amount),
        categoryName: t.categoryName,
        description: t.description,
        accountId: t.accountId,
        paid: t.paid,
      },
      nextRunAt: day(d.nextRunAt),
    };
  });

  // ---------------------------------------------------------------------------
  // Budgets (write)
  // ---------------------------------------------------------------------------

  tool('recta_create_budget', {
    description:
      'Cria um orçamento (limite mensal) para uma categoria num mês. categoryName GENERAL = limite do total de despesas (ou receitas) do mês. ' +
      'Falha se já existir um para a mesma categoria, mês e tipo: aí use recta_update_budget. Sem month, usa o mês atual.',
    inputSchema: {
      householdId,
      categoryName: z.string().min(1).describe(categoryHelp + ' Ou GENERAL para o total do mês.'),
      type: z.enum(['EXPENSE', 'INCOME']).default('EXPENSE').describe('Tem que bater com o tipo da categoria.'),
      monthlyLimit: z.number().positive(),
      month: isoMonth.optional(),
    },
    annotations: NOT_IDEMPOTENT,
  }, async ({ month, ...input }) =>
    compactBudget((await api('POST', '/budgets', { body: { ...input, month: `${month ?? currentMonth()}-01` } })).data || {}));

  tool('recta_update_budget', {
    description: 'Muda o limite mensal de um orçamento ou o mês a que ele pertence.',
    inputSchema: {
      budgetId: uuid(),
      monthlyLimit: z.number().positive().optional(),
      month: isoMonth.optional(),
    },
    annotations: WRITE,
  }, async ({ budgetId, monthlyLimit, month }) => {
    const body: { monthlyLimit?: number; month?: string } = {};
    if (monthlyLimit !== undefined) body.monthlyLimit = monthlyLimit;
    // The route reads month with z.coerce.date (UTC) and then takes day 1 in server time: the
    // middle of the month lands in the right month whatever the server timezone is.
    if (month) body.month = `${month}-15`;
    return compactBudget((await api('PATCH', `/budgets/${budgetId}`, { body })).data || {});
  });

  tool('recta_delete_budget', {
    description: 'Apaga um orçamento. Não mexe em transações. Não tem volta: confirme com o usuário antes.',
    inputSchema: { budgetId: uuid() },
    annotations: DESTRUCTIVE,
  }, async ({ budgetId }) => {
    await api('DELETE', `/budgets/${budgetId}`);
    return { deleted: budgetId };
  });

  // ---------------------------------------------------------------------------
  // Month plan (write)
  // ---------------------------------------------------------------------------

  tool('recta_apply_month_plan', {
    description:
      'Salva limites como orçamentos de despesa do mês (só categorias de despesa): cria ou sobrescreve o limite de cada categoria enviada; ' +
      'monthlyLimit 0 apaga o orçamento dessa categoria. As outras categorias não mudam. ' +
      'Normalmente usa os valores sugeridos por recta_get_month_plan. Sobrescreve limites existentes: confirme com o usuário antes.',
    inputSchema: {
      householdId,
      month: isoMonth,
      budgets: z.array(z.object({
        categoryName: z.string().min(1).describe(categoryHelp),
        monthlyLimit: z.number().min(0),
      })).min(1).max(100),
    },
    annotations: DESTRUCTIVE,
  }, async (body) => (await api('POST', '/insights/plan/apply', { body })).data);

  tool('recta_set_plan_excluded_categories', {
    description:
      'Tira categorias do plano do mês e dos alertas de gasto (excluded=true) ou devolve elas ao plano (excluded=false). ' +
      'Não apaga orçamentos nem transações. Devolve a lista atual de categorias fora do plano.',
    inputSchema: {
      householdId,
      categoryNames: z.array(z.string().min(1)).min(1).max(50).describe(categoryHelp),
      excluded: z.boolean(),
    },
    annotations: WRITE,
  }, async ({ householdId, categoryNames, excluded }) => {
    let last: unknown;
    for (const categoryName of categoryNames) {
      last = (await api('PUT', '/insights/plan/excluded', { body: { householdId, categoryName, excluded } })).data;
    }
    return last;
  });
}
