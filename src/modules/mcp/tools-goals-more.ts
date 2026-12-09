import { z } from 'zod';
import {
  CATEGORIES, DESTRUCTIVE, RO, WRITE, canWrite, isoDate, uuid, type ToolContext, type ToolFn,
} from './tool-kit.js';

/**
 * Savings goals, custom category editing, splits, households (read only), notifications and
 * user preferences. Every id that goes into a path is a UUID (or, for GET /categories/:id, a
 * system category enum value). Outputs never carry other members' emails.
 */

const WRITE_REPEATS: typeof WRITE = { ...WRITE, idempotentHint: false };

const num = (v: unknown) => (v === null || v === undefined ? v : Number(v));
const day = (v: unknown) => (v ? String(v).slice(0, 10) : null);

/** Compact goal with progress (GET /:goalId and /add do not compute it; the list does). */
const compactGoal = (g: any) => {
  const target = Number(g.targetAmount);
  const current = Number(g.currentAmount);
  return {
    id: g.id,
    name: g.name,
    targetAmount: target,
    currentAmount: current,
    remaining: Math.round((target - current) * 100) / 100,
    percentage: target > 0 ? Math.round((current / target) * 10_000) / 100 : 0,
    isCompleted: current >= target,
    targetDate: day(g.targetDate),
    accountId: g.accountId ?? null,
    householdId: g.householdId,
  };
};

const compactCategory = (c: any) => ({
  id: c.id,
  name: c.name,
  type: c.type,
  color: c.color ?? null,
  icon: c.icon ?? null,
  isSystem: Boolean(c.isSystem),
  categoryName: c.isSystem ? c.id : `CUSTOM:${c.id}`,
});

/** Split without the member's email (the API includes it; other members' emails stay out). */
const compactSplit = (s: any) => ({
  id: s.id,
  transactionId: s.transactionId,
  userId: s.userId,
  member: s.user?.displayName ?? null,
  amount: num(s.amount),
  paid: s.paid,
  paidAt: s.paidAt ?? null,
});

const compactNotification = (n: any) => ({
  id: n.id,
  type: n.type,
  status: n.status,
  title: n.title,
  message: n.message,
  createdAt: n.createdAt,
});

const NOTIFICATION_TYPES = ['HOUSEHOLD_INVITE', 'BUDGET_ALERT', 'TRANSACTION_REMINDER', 'GOAL_UPDATE'] as const;

/** System category enum value or custom category UUID: the only ids GET /categories/:id gets. */
const categoryIdSchema = z.union([z.enum(CATEGORIES as [string, ...string[]]), uuid()]);

export function registerGoalsAndMoreTools(tool: ToolFn, ctx: ToolContext): void {
  const { api } = ctx;

  // ---------------------------------------------------------------------------
  // Read tools
  // ---------------------------------------------------------------------------

  tool('recta_get_savings_goal', {
    description: 'Mostra uma meta de economia (caixinha): alvo, valor guardado, quanto falta, porcentagem e prazo.',
    inputSchema: { goalId: uuid() },
    annotations: RO,
  }, async ({ goalId }) => compactGoal((await api('GET', `/savings-goals/${goalId}`)).data));

  tool('recta_get_category', {
    description:
      'Mostra uma categoria pelo id: nome do sistema (ex.: FOOD) ou uuid de categoria própria (sem o prefixo CUSTOM:).',
    inputSchema: { categoryId: categoryIdSchema },
    annotations: RO,
  }, async ({ categoryId }) => compactCategory((await api('GET', `/categories/${categoryId}`)).data));

  tool('recta_list_splits', {
    description:
      'Mostra a divisão de uma transação dividida entre membros da casa: quem deve quanto e se já pagou. Vazio se a transação não é dividida.',
    inputSchema: { transactionId: uuid(), householdId: uuid().optional() },
    annotations: RO,
  }, async ({ transactionId, householdId }) => {
    const r = await api('GET', `/transactions/${transactionId}/splits`, { query: { householdId } });
    return ((r.data as any[]) || []).map(compactSplit);
  });

  tool('recta_get_household', {
    description: 'Mostra uma casa (household): nome e quantos membros, contas e transações ela tem.',
    inputSchema: { householdId: uuid() },
    annotations: RO,
  }, async ({ householdId }) => {
    const h = (await api('GET', `/households/${householdId}`)).data || {};
    return {
      id: h.id,
      name: h.name,
      createdAt: h.createdAt,
      members: h._count?.members,
      accounts: h._count?.accounts,
      transactions: h._count?.transactions,
    };
  });

  tool('recta_list_household_members', {
    description: 'Lista os membros de uma casa com nome e papel (OWNER, EDITOR, VIEWER). Não mostra e-mails.',
    inputSchema: { householdId: uuid() },
    annotations: RO,
  }, async ({ householdId }) => {
    const r = await api('GET', `/households/${householdId}/members`);
    return ((r.data as any[]) || []).map((m) => ({
      userId: m.userId,
      displayName: m.user?.displayName ?? null,
      role: m.role,
      since: m.createdAt,
    }));
  });

  tool('recta_list_notifications', {
    description: 'Lista as notificações do usuário (mais novas primeiro) e quantas estão não lidas.',
    inputSchema: {
      status: z.enum(['UNREAD', 'READ', 'ARCHIVED']).optional(),
      type: z.enum(NOTIFICATION_TYPES).optional(),
      limit: z.number().int().min(1).max(100).default(20),
      cursor: uuid().optional().describe('nextCursor da página anterior'),
    },
    annotations: RO,
  }, async ({ status, type, limit, cursor }) => {
    const r = await api('GET', '/notifications', { query: { status, type, limit, cursor } });
    const count = await api('GET', '/notifications/unread/count');
    return {
      unreadCount: count.data?.count ?? 0,
      notifications: ((r.data as any[]) || []).map(compactNotification),
      nextCursor: r.pagination?.hasMore ? r.pagination.nextCursor : undefined,
    };
  });

  tool('recta_get_referral_code', {
    description: 'Mostra o código de indicação do usuário e quantas pessoas ele já indicou.',
    annotations: RO,
  }, async () => {
    const d = (await api('GET', '/users/me/referral-code')).data || {};
    return { referralCode: d.referralCode, referralCount: d.referralCount };
  });

  if (!canWrite(ctx)) return;

  // ---------------------------------------------------------------------------
  // Write tools (scope 'write')
  // ---------------------------------------------------------------------------

  tool('recta_create_savings_goal', {
    description:
      'Cria uma meta de economia (caixinha). currentAmount é o que já está guardado (não pode passar do alvo). ' +
      'accountId só vincula a meta a uma conta; não mexe no saldo.',
    inputSchema: {
      name: z.string().min(1).max(100),
      targetAmount: z.number().positive(),
      currentAmount: z.number().min(0).optional(),
      targetDate: isoDate.optional(),
      accountId: uuid().optional(),
      householdId: uuid().optional(),
    },
    annotations: WRITE_REPEATS,
  }, async (input) => compactGoal((await api('POST', '/savings-goals', { body: input })).data));

  tool('recta_update_savings_goal', {
    description:
      'Edita uma meta de economia: nome, alvo, valor guardado, prazo ou conta vinculada (null remove prazo/conta). ' +
      'O valor guardado não pode passar do alvo. Não mexe no saldo das contas.',
    inputSchema: {
      goalId: uuid(),
      name: z.string().min(1).max(100).optional(),
      targetAmount: z.number().positive().optional(),
      currentAmount: z.number().min(0).optional(),
      targetDate: isoDate.nullable().optional(),
      accountId: uuid().nullable().optional(),
    },
    annotations: WRITE,
  }, async ({ goalId, ...body }) => compactGoal((await api('PATCH', `/savings-goals/${goalId}`, { body })).data));

  tool('recta_add_to_savings_goal', {
    description:
      'Soma um valor ao que está guardado numa meta de economia. Só atualiza a meta: não cria transação nem mexe no saldo de nenhuma conta. ' +
      'Não pode passar do alvo. Repetir a chamada soma de novo.',
    inputSchema: { goalId: uuid(), amount: z.number().positive() },
    annotations: WRITE_REPEATS,
  }, async ({ goalId, amount }) =>
    compactGoal((await api('POST', `/savings-goals/${goalId}/add`, { body: { amount } })).data));

  tool('recta_delete_savings_goal', {
    description: 'Apaga uma meta de economia. Não mexe no saldo das contas. Não tem volta: confirme com o usuário antes.',
    inputSchema: { goalId: uuid() },
    annotations: DESTRUCTIVE,
  }, async ({ goalId }) => {
    await api('DELETE', `/savings-goals/${goalId}`);
    return { deleted: goalId };
  });

  tool('recta_update_category', {
    description:
      'Edita uma categoria própria (nome, ícone, cor). O tipo (receita/despesa) não muda. Categorias do sistema não podem ser editadas. ' +
      'Use o uuid sem o prefixo CUSTOM:. As transações que usam a categoria continuam nela.',
    inputSchema: {
      categoryId: uuid(),
      name: z.string().min(1).max(100).optional(),
      icon: z.string().max(50).nullable().optional(),
      color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).nullable().optional(),
    },
    annotations: WRITE,
  }, async ({ categoryId, ...body }) =>
    compactCategory({ ...(await api('PATCH', `/categories/${categoryId}`, { body })).data, isSystem: false }));

  tool('recta_delete_category', {
    description:
      'Apaga uma categoria própria (uuid sem o prefixo CUSTOM:). Só funciona se nenhuma transação, orçamento ou recorrência usa a categoria; ' +
      'se usar, o Recta recusa e nada muda (recategorize antes). Não tem volta: confirme com o usuário antes.',
    inputSchema: { categoryId: uuid() },
    annotations: DESTRUCTIVE,
  }, async ({ categoryId }) => {
    await api('DELETE', `/categories/${categoryId}`);
    return { deleted: categoryId };
  });

  tool('recta_mark_split_paid', {
    description:
      'Marca a sua parte de uma transação dividida como paga (ou não paga com paid=false). Só vale para a parte do próprio usuário. ' +
      'Não cria transação nem mexe no saldo.',
    inputSchema: { splitId: uuid(), paid: z.boolean().default(true) },
    annotations: WRITE,
  }, async ({ splitId, paid }) => compactSplit((await api('PATCH', `/transactions/splits/${splitId}`, { body: { paid } })).data));

  tool('recta_mark_notifications_read', {
    description: 'Marca notificações como lidas: as dos ids informados, ou todas com all=true.',
    inputSchema: {
      notificationIds: z.array(uuid()).min(1).max(100).optional(),
      all: z.boolean().default(false),
    },
    annotations: WRITE,
  }, async ({ notificationIds, all }) => {
    if (all) {
      const r = await api('POST', '/notifications/read-all');
      return { markedRead: r.data?.count ?? 0 };
    }
    if (!notificationIds?.length) throw new Error('Informe notificationIds ou all=true.');
    for (const id of notificationIds) await api('POST', `/notifications/${id}/read`);
    return { markedRead: notificationIds.length };
  });

  tool('recta_update_preferences', {
    description:
      'Muda preferências do usuário: tema (light/dark), moeda base (ex.: BRL), idioma (ex.: pt-BR) e país (ex.: BR). Só esses campos.',
    inputSchema: {
      theme: z.enum(['light', 'dark']).optional(),
      baseCurrency: z.string().regex(/^[A-Z]{3}$/, 'Código ISO 4217, ex.: BRL').optional(),
      locale: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/, 'Ex.: pt-BR, en-US').optional(),
      country: z.string().regex(/^[A-Z]{2}$/, 'Código ISO 3166, ex.: BR').optional(),
    },
    annotations: WRITE,
  }, async ({ theme, baseCurrency, locale, country }) => {
    // Explicit whitelist: nothing else from the input reaches the API.
    const body = Object.fromEntries(
      Object.entries({ theme, baseCurrency, locale, country }).filter(([, v]) => v !== undefined)
    );
    if (Object.keys(body).length === 0) throw new Error('Informe ao menos um campo.');
    const u = (await api('PUT', '/users/me/preferences', { body })).data || {};
    return { theme: u.theme, baseCurrency: u.baseCurrency, locale: u.locale, country: u.country };
  });
}
