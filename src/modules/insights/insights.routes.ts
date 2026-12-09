import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authMiddleware } from '../../shared/middleware/auth.middleware.js';
import {
  requireHouseholdMember,
  requireEditor,
  ensurePersonalHousehold,
} from '../../shared/middleware/authorization.middleware.js';
import { categoryNameSchema } from '../categories/categories.schema.js';
import { money } from '../../shared/utils/money.js';
import * as insights from './insights.service.js';

const householdQuery = z.object({ householdId: z.string().uuid().optional() });
const monthQuery = householdQuery.extend({ month: z.string().regex(/^\d{4}-\d{2}$/) });
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

const applyPlanBody = z.object({
  householdId: z.string().uuid().optional(),
  month: z.string().regex(/^\d{4}-\d{2}$/),
  budgets: z.array(z.object({ categoryName: categoryNameSchema, monthlyLimit: money().refine((v) => v >= 0) })).min(1).max(100),
});

const planExclusionBody = z.object({
  householdId: z.string().uuid().optional(),
  categoryName: categoryNameSchema,
  excluded: z.boolean(),
});

const importPreviewBody = z.object({
  householdId: z.string().uuid().optional(),
  accountId: z.string().uuid(),
  toleranceDays: z.number().int().min(0).max(10).default(2),
  rows: z
    .array(z.object({ externalId: z.string().min(1).max(500), date: day, amount: z.number().refine((v) => v !== 0), description: z.string().max(500).optional(), clientId: z.string().uuid().optional() }))
    .min(1)
    .max(3000),
});

const objectResponse = {
  200: {
    type: 'object',
    properties: { success: { type: 'boolean' }, data: { type: 'object', additionalProperties: true } },
  },
};
const arrayResponse = {
  200: {
    type: 'object',
    properties: { success: { type: 'boolean' }, data: { type: 'array', items: { type: 'object', additionalProperties: true } } },
  },
};

/**
 * Financial health (fdbk: "como eu tô?"): what is free to spend, the projected balance until the
 * end of the month, honest insights, a realistic plan and statement import.
 */
export async function insightsRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authMiddleware());

  app.get('/health', {
    schema: {
      description: 'Free-to-spend, projected balance timeline, data quality and insights (read-only)',
      tags: ['Insights'],
      security: [{ bearerAuth: [] }],
      querystring: { type: 'object', properties: { householdId: { type: 'string', format: 'uuid' } } },
      response: objectResponse,
    },
  }, async (request, reply) => {
    const query = householdQuery.parse(request.query);
    const householdId = query.householdId || (await ensurePersonalHousehold(request));
    await requireHouseholdMember(request, householdId);
    return reply.send({ success: true, data: await insights.getFinancialHealth(householdId) });
  });

  app.get('/plan', {
    schema: {
      description: 'Realistic monthly plan: budgets suggested from real history, income to plan on, late bills (read-only)',
      tags: ['Insights'],
      security: [{ bearerAuth: [] }],
      querystring: {
        type: 'object',
        required: ['month'],
        properties: { householdId: { type: 'string', format: 'uuid' }, month: { type: 'string', pattern: '^\\d{4}-\\d{2}$' } },
      },
      response: objectResponse,
    },
  }, async (request, reply) => {
    const query = monthQuery.parse(request.query);
    const householdId = query.householdId || (await ensurePersonalHousehold(request));
    await requireHouseholdMember(request, householdId);
    return reply.send({ success: true, data: await insights.getMonthPlan(householdId, query.month) });
  });

  app.post('/plan/apply', {
    schema: {
      description: 'Save the plan as the month expense budgets (upsert per category; 0 removes it) (EDITOR+)',
      tags: ['Insights'],
      security: [{ bearerAuth: [] }],
      body: { type: 'object', properties: { month: { type: 'string' }, budgets: { type: 'array', items: { type: 'object' } } } },
      response: objectResponse,
    },
  }, async (request, reply) => {
    const body = applyPlanBody.parse(request.body);
    const householdId = body.householdId || (await ensurePersonalHousehold(request));
    await requireEditor(request, householdId);
    return reply.send({ success: true, data: await insights.applyPlan(householdId, body.month, body.budgets) });
  });

  app.put('/plan/excluded', {
    schema: {
      description: 'Keep a category out of the month plan and its spending alerts, or put it back (EDITOR+)',
      tags: ['Insights'],
      security: [{ bearerAuth: [] }],
      body: { type: 'object', properties: { categoryName: { type: 'string' }, excluded: { type: 'boolean' } } },
      response: objectResponse,
    },
  }, async (request, reply) => {
    const body = planExclusionBody.parse(request.body);
    const householdId = body.householdId || (await ensurePersonalHousehold(request));
    await requireEditor(request, householdId);
    return reply.send({ success: true, data: await insights.setPlanExclusion(householdId, body.categoryName, body.excluded) });
  });

  app.get('/recategorize', {
    schema: {
      description: 'Transactions in "other" categories that the history can categorise (read-only)',
      tags: ['Insights'],
      security: [{ bearerAuth: [] }],
      querystring: { type: 'object', properties: { householdId: { type: 'string', format: 'uuid' } } },
      response: arrayResponse,
    },
  }, async (request, reply) => {
    const query = householdQuery.parse(request.query);
    const householdId = query.householdId || (await ensurePersonalHousehold(request));
    await requireHouseholdMember(request, householdId);
    return reply.send({ success: true, data: await insights.getRecategorizeSuggestions(householdId) });
  });

  app.post('/import/preview', {
    schema: {
      description: 'Match bank statement lines against the account: duplicates, new lines and a suggested category (read-only)',
      tags: ['Insights'],
      security: [{ bearerAuth: [] }],
      body: { type: 'object', properties: { accountId: { type: 'string' }, rows: { type: 'array', items: { type: 'object' } } } },
      response: objectResponse,
    },
  }, async (request, reply) => {
    const body = importPreviewBody.parse(request.body);
    const householdId = body.householdId || (await ensurePersonalHousehold(request));
    await requireHouseholdMember(request, householdId);
    return reply.send({ success: true, data: await insights.previewImport(householdId, body.accountId, body.rows, body.toleranceDays) });
  });
}
