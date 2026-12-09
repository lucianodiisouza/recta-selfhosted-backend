import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { uuidv5 } from './uuidv5.js';
import { ApiCallError } from './api-client.js';
import {
  MAX_BATCH_ITEMS, categoryHelp, isoDate, isoMonth, RO, WRITE, createTool, currentMonth, type ToolContext,
} from './tool-kit.js';
import { registerAccountCardTools } from './tools-accounts-cards.js';
import { registerPlanningTools } from './tools-planning.js';
import { registerGoalsAndMoreTools } from './tools-goals-more.js';

export { MAX_BATCH_ITEMS, type ToolContext } from './tool-kit.js';

/**
 * Recta MCP tools. Ported from recta-mcp/src/server.js (names, schemas, descriptions, annotations
 * and the externalId → clientId logic are kept so behavior matches); the generic recta_get became
 * named read tools. Every tool goes through the REST API (ApiFn), never to the database.
 */


interface RectaTx {
  id: string;
  date: string;
  type: string;
  amount: number | string;
  categoryName?: string;
  description?: string;
  accountId?: string | null;
  fromAccountId?: string | null;
  toAccountId?: string | null;
  paid?: boolean;
  clientId?: string | null;
}

const compactTx = (t: RectaTx) => ({
  id: t.id,
  date: String(t.date).slice(0, 10),
  type: t.type,
  amount: Number(t.amount),
  category: t.categoryName,
  description: t.description,
  accountId: t.accountId,
  fromAccountId: t.fromAccountId || undefined,
  toAccountId: t.toAccountId || undefined,
  paid: t.paid,
  clientId: t.clientId || undefined,
});

/** Registers the Recta tools on `server`; write tools only when the connection has the write scope. */
export function registerRectaTools(server: McpServer, ctx: ToolContext): void {
  const { api } = ctx;

  const tool = createTool(server, ctx);

  async function listAllTransactions(q: Record<string, string | number | undefined>, maxItems: number): Promise<RectaTx[]> {
    const out: RectaTx[] = [];
    let cursor: string | undefined;
    do {
      const page = await api('GET', '/transactions', { query: { ...q, limit: 100, cursor } });
      out.push(...((page.data as RectaTx[]) || []));
      cursor = page.pagination?.hasMore ? page.pagination.nextCursor : undefined;
    } while (cursor && out.length < maxItems);
    return out.slice(0, maxItems);
  }

  // ---------------------------------------------------------------------------
  // Read tools
  // ---------------------------------------------------------------------------

  tool('recta_whoami', {
    description: 'Mostra o usuário logado no Recta (confere se o login do MCP está funcionando).',
    annotations: RO,
  }, async () => {
    const u = (await api('GET', '/users/me')).data || {};
    return { id: u.id, email: u.email, displayName: u.displayName, isPremium: u.isPremium };
  });

  tool('recta_list_households', {
    description: 'Lista as casas (households) do usuário. Sem householdId, as outras ferramentas usam a casa pessoal.',
    annotations: RO,
  }, async () => (await api('GET', '/households')).data);

  tool('recta_list_accounts', {
    description: 'Lista contas bancárias e cartões (id, nome, tipo, saldo). Use os ids em accountId.',
    inputSchema: { householdId: z.string().uuid().optional() },
    annotations: RO,
  }, async ({ householdId }) => {
    const r = await api('GET', '/accounts', { query: { householdId } });
    const list: any[] = Array.isArray(r.data) ? r.data : r.data?.accounts || [];
    return list.map((a) => ({ id: a.id, name: a.name, type: a.type, balance: a.balance, isActive: a.isActive }));
  });

  tool('recta_list_categories', {
    description: 'Lista as categorias (do sistema e próprias) com o nome a usar em categoryName.',
    inputSchema: { householdId: z.string().uuid().optional() },
    annotations: RO,
  }, async ({ householdId }) => (await api('GET', '/categories', { query: { householdId } })).data);

  tool('recta_list_transactions', {
    description: 'Lista transações já lançadas no Recta, com filtros. Pagina sozinho até maxItems.',
    inputSchema: {
      householdId: z.string().uuid().optional(),
      startDate: isoDate.optional(),
      endDate: isoDate.optional(),
      accountId: z.string().uuid().optional(),
      type: z.enum(['INCOME', 'EXPENSE', 'TRANSFER', 'ALLOCATION']).optional(),
      search: z.string().max(100).optional(),
      maxItems: z.number().int().min(1).max(2000).default(500),
    },
    annotations: RO,
  }, async ({ maxItems, ...q }) => {
    const rows = await listAllTransactions(q, maxItems);
    return { count: rows.length, transactions: rows.map(compactTx) };
  });

  tool('recta_match_statement', {
    description:
      'Compara linhas de um extrato com o que já está no Recta numa conta e devolve só as que faltam. ' +
      'Casa por clientId (de importações anteriores) ou por valor igual (em módulo) com data até toleranceDays de distância. ' +
      'Transferências do Recta que tocam a conta também contam. ' +
      'Linhas que casam com um lançamento ainda NÃO pago (ex.: gerado por recorrência) vêm em pendingMatches: ' +
      'o pagamento aconteceu, então marque esse lançamento como pago (recta_update_transactions paid=true) em vez de ignorar a linha ou lançar de novo.',
    inputSchema: {
      householdId: z.string().uuid().optional(),
      accountId: z.string().uuid(),
      toleranceDays: z.number().int().min(0).max(10).default(2),
      rows: z.array(z.object({
        externalId: z.string().min(1).describe('Id estável da linha no extrato (ex.: banco + data/hora + valor + descrição)'),
        date: isoDate,
        amount: z.number().describe('Valor com sinal: negativo = saída, positivo = entrada'),
        description: z.string().optional(),
      })).min(1).max(2000),
    },
    annotations: RO,
  }, async ({ householdId, accountId, toleranceDays, rows }) => {
    const dates = rows.map((r) => r.date).sort();
    const shift = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);
    const existing = (await listAllTransactions(
      { householdId, startDate: shift(dates[0]!, -toleranceDays), endDate: shift(dates.at(-1)!, toleranceDays) },
      5000
    )).filter((t) => t.accountId === accountId || t.fromAccountId === accountId || t.toAccountId === accountId);
    const used = new Set<string>();
    const byClient = new Map(existing.filter((t) => t.clientId).map((t) => [t.clientId as string, t]));
    // Candidates by |amount| in cents with the date parsed once: O(rows + existing), not rows × existing.
    const cents = (n: number) => Math.round(Math.abs(n) * 100);
    const byAmount = new Map<number, { t: RectaTx; time: number }[]>();
    for (const t of existing) {
      const key = cents(Number(t.amount));
      const list = byAmount.get(key) ?? [];
      list.push({ t, time: Date.parse(String(t.date).slice(0, 10)) });
      byAmount.set(key, list);
    }
    const tolerance = toleranceDays * 86_400_000;
    const missing: typeof rows = [];
    const matched: { externalId: string; rectaId: string }[] = [];
    const pendingMatches: unknown[] = [];
    for (const r of rows) {
      const cid = uuidv5(r.externalId);
      let hit = byClient.get(cid);
      if (!hit) {
        const time = Date.parse(r.date);
        hit = byAmount.get(cents(r.amount))?.find((c) => !used.has(c.t.id) && Math.abs(c.time - time) <= tolerance)?.t;
      }
      if (hit) {
        used.add(hit.id);
        if (hit.paid === false) pendingMatches.push({ ...r, rectaId: hit.id, rectaDescription: hit.description, rectaDate: String(hit.date).slice(0, 10) });
        else matched.push({ externalId: r.externalId, rectaId: hit.id });
      } else missing.push(r);
    }
    return {
      total: rows.length,
      alreadyInRecta: matched.length,
      missingCount: missing.length,
      missing,
      pendingMatchesCount: pendingMatches.length,
      pendingMatches,
    };
  });

  tool('recta_dashboard_summary', {
    description:
      'Resumo do mês: receitas, despesas e saldo, tendência contra o mês anterior, previsão dos próximos meses e gastos por categoria. ' +
      'Sem month, usa o mês atual. Sem householdId, usa a casa pessoal.',
    inputSchema: { householdId: z.string().uuid().optional(), month: isoMonth.optional() },
    annotations: RO,
  }, async ({ householdId, month }) => {
    // /dashboard/overview requires householdId; the personal household is the oldest one.
    let id = householdId;
    if (!id) {
      const list: { id: string; createdAt?: string }[] = (await api('GET', '/households')).data || [];
      id = [...list].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0]?.id;
      if (!id) throw new Error('Nenhuma casa encontrada para este usuário.');
    }
    return (await api('GET', '/dashboard/overview', { query: { householdId: id, month: month ?? currentMonth() } })).data;
  });

  tool('recta_list_recurring', {
    description: 'Lista as recorrências (contas fixas, assinaturas, salário) com valor, frequência e próxima data.',
    inputSchema: {
      householdId: z.string().uuid().optional(),
      activeOnly: z.boolean().default(true).describe('Só as ativas (padrão). false traz também as pausadas.'),
    },
    annotations: RO,
  }, async ({ householdId, activeOnly }) =>
    (await api('GET', '/recurring-transactions', { query: { householdId, isActive: activeOnly ? true : undefined } })).data);

  tool('recta_list_budgets', {
    description: 'Lista os orçamentos com o limite, quanto já foi gasto e quanto falta no mês. Sem month, usa o mês atual.',
    inputSchema: { householdId: z.string().uuid().optional(), month: isoMonth.optional() },
    annotations: RO,
  }, async ({ householdId, month }) =>
    (await api('GET', '/budgets/summary', { query: { householdId, month: month ?? currentMonth() } })).data);

  tool('recta_list_savings_goals', {
    description: 'Lista as metas de economia (caixinhas) com valor alvo, valor guardado e prazo.',
    inputSchema: { householdId: z.string().uuid().optional() },
    annotations: RO,
  }, async ({ householdId }) => (await api('GET', '/savings-goals', { query: { householdId } })).data);

  tool('recta_financial_health', {
    description:
      'Saúde financeira: quanto dá para gastar até o fim do mês, saldo projetado com as recorrências, qualidade dos dados e alertas.',
    inputSchema: { householdId: z.string().uuid().optional() },
    annotations: RO,
  }, async ({ householdId }) => (await api('GET', '/insights/health', { query: { householdId } })).data);

  // Area tools (each file registers its write tools only with the write scope).
  registerAccountCardTools(tool, ctx);
  registerPlanningTools(tool, ctx);
  registerGoalsAndMoreTools(tool, ctx);

  if (!ctx.scopes.includes('write')) return;

  // ---------------------------------------------------------------------------
  // Write tools (scope 'write')
  // ---------------------------------------------------------------------------

  tool('recta_create_transactions', {
    description:
      `Lança receitas/despesas em lote (até ${MAX_BATCH_ITEMS} por chamada; envia de 100 em 100). Valores sempre positivos; o tipo vem da categoria. ` +
      'Com externalId, a importação é idempotente: rodar de novo não duplica. Use dryRun para conferir antes. ' +
      'Atenção: transações com paid=true alteram o saldo da conta no Recta.',
    inputSchema: {
      householdId: z.string().uuid().optional(),
      dryRun: z.boolean().default(false),
      transactions: z.array(z.object({
        accountId: z.string().uuid(),
        categoryName: z.string().describe(categoryHelp),
        amount: z.number().positive(),
        date: isoDate,
        description: z.string().max(255).optional(),
        notes: z.string().max(1000).optional(),
        paid: z.boolean().default(true),
        externalId: z.string().optional().describe('Id estável da linha do extrato; vira clientId (UUID v5)'),
      })).min(1).max(MAX_BATCH_ITEMS),
    },
    annotations: WRITE,
  }, async ({ householdId, dryRun, transactions }) => {
    const rows = transactions.map(({ externalId, ...t }) => ({ ...t, ...(externalId ? { clientId: uuidv5(externalId) } : {}) }));
    const totals = rows.reduce<Record<string, number>>((acc, r) => {
      acc[r.categoryName] = Math.round(((acc[r.categoryName] || 0) + r.amount) * 100) / 100;
      return acc;
    }, {});
    if (dryRun) return { dryRun: true, count: rows.length, totalsByCategory: totals };
    let created = 0;
    let replayed = 0;
    for (let i = 0; i < rows.length; i += 100) {
      const chunk = rows.slice(i, i + 100);
      try {
        const r = await api('POST', '/transactions/batch', { body: { householdId, transactions: chunk } });
        created += r.data?.count || 0;
        replayed += r.data?.replayed || 0;
      } catch (e) {
        const err = new ApiCallError(
          `Parou no lote que começa na linha ${i} (já criadas antes dele: ${created}). ${(e as Error).message}`,
          e instanceof ApiCallError ? e.status : 0
        );
        throw err;
      }
    }
    return { created, alreadyExisted: replayed, totalsByCategory: totals };
  });

  tool('recta_create_transfer', {
    description: 'Registra uma movimentação entre duas contas suas (não conta como receita nem despesa). Com externalId é idempotente.',
    inputSchema: {
      householdId: z.string().uuid().optional(),
      fromAccountId: z.string().uuid(),
      toAccountId: z.string().uuid(),
      amount: z.number().positive(),
      date: isoDate,
      description: z.string().max(255).optional(),
      externalId: z.string().optional(),
    },
    annotations: WRITE,
  }, async ({ externalId, ...t }) => {
    const r = await api('POST', '/transactions/transfers', { body: { ...t, ...(externalId ? { clientId: uuidv5(externalId) } : {}) } });
    return compactTx(r.data);
  });

  tool('recta_delete_transaction', {
    description: 'Apaga uma transação pelo id (desfaz o efeito no saldo). Não tem volta: confirme com o usuário antes.',
    inputSchema: { transactionId: z.string().uuid() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, async ({ transactionId }) => {
    await api('DELETE', `/transactions/${transactionId}`);
    return { deleted: transactionId };
  });

  tool('recta_update_transactions', {
    description: `Edita transações existentes (PATCH /transactions/:id), uma por item, até ${MAX_BATCH_ITEMS} por chamada: categoria, descrição, conta, valor, data, pago, notas. Valor sempre positivo. Mudar valor, conta ou pago altera o saldo.`,
    inputSchema: {
      updates: z.array(z.object({
        transactionId: z.string().uuid(),
        categoryName: z.string().optional(),
        description: z.string().max(255).optional(),
        accountId: z.string().uuid().optional(),
        amount: z.number().positive().optional(),
        date: z.string().optional(),
        paid: z.boolean().optional(),
        notes: z.string().max(1000).nullable().optional(),
      })).min(1).max(MAX_BATCH_ITEMS),
    },
    annotations: WRITE,
  }, async ({ updates }) => {
    const done: string[] = [];
    const failed: { transactionId: string; error: string }[] = [];
    for (const { transactionId, ...body } of updates) {
      try {
        await api('PATCH', `/transactions/${transactionId}`, { body });
        done.push(transactionId);
      } catch (e) {
        failed.push({ transactionId, error: (e as Error).message });
      }
    }
    return { updated: done.length, failed };
  });

  tool('recta_create_category', {
    description: 'Cria uma categoria personalizada (receita ou despesa). Use o id devolvido como categoryName "CUSTOM:<id>" nas transações.',
    inputSchema: {
      name: z.string().min(1).max(100),
      type: z.enum(['INCOME', 'EXPENSE']),
      color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
      icon: z.string().max(50).optional(),
      householdId: z.string().uuid().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (input) => {
    const res = await api('POST', '/categories', { body: input });
    const cat = res?.data ?? res;
    return { ...cat, categoryName: `CUSTOM:${cat.id}` };
  });
}
