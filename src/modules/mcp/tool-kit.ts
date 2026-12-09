import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { FastifyBaseLogger } from 'fastify';
import type { McpScope } from '../../shared/middleware/auth.middleware.js';
import { ApiCallError, type ApiFn } from './api-client.js';

/** Shared building blocks of the MCP tools (tools.ts and the tools-*.ts area files). */

/** Max items per call of the batch write tools (keeps one tool call within a few internal calls). */
export const MAX_BATCH_ITEMS = 200;

export interface ToolContext {
  api: ApiFn;
  scopes: readonly McpScope[];
  log: Pick<FastifyBaseLogger, 'info' | 'warn'>;
  grantId?: string;
}

export const ok = (data: unknown): CallToolResult => ({
  content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }],
});
export const fail = (err: unknown): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text: String((err as Error)?.message || err) }],
});

export const CATEGORIES = [
  'SALARY', 'FREELANCE', 'INVESTMENTS', 'SALES', 'RENTAL_INCOME', 'OTHER_INCOME',
  'FOOD', 'TRANSPORTATION', 'HOUSING', 'HEALTHCARE', 'EDUCATION', 'ENTERTAINMENT', 'CLOTHING',
  'UTILITIES', 'SUBSCRIPTIONS', 'ONLINE_SHOPPING', 'GROCERIES', 'RESTAURANT', 'FUEL', 'PHARMACY', 'OTHER_EXPENSES',
];
export const categoryHelp =
  'Categoria do sistema (' + CATEGORIES.join(', ') + ') ou categoria própria no formato CUSTOM:<uuid> (veja recta_list_categories). ' +
  'O tipo (receita/despesa) vem da categoria.';

export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
export const isoMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM');

export const RO: ToolAnnotations = { readOnlyHint: true, openWorldHint: true };
export const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
/** Deletes or undoes something: clients should confirm with the user first. */
export const DESTRUCTIVE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };

/** UUID path parameter: ids are interpolated into REST paths, so nothing but a UUID gets through. */
export const uuid = () => z.string().uuid();

export const currentMonth = () => new Date().toISOString().slice(0, 7);

export type ToolFn = <Shape extends z.ZodRawShape>(
  name: string,
  config: { description: string; inputSchema?: Shape; annotations: ToolAnnotations },
  fn: (args: z.objectOutputType<Shape, z.ZodTypeAny>) => Promise<unknown>
) => void;

export const canWrite = (ctx: ToolContext) => ctx.scopes.includes('write');

/** Returns the `tool()` registrar bound to one server and connection. */
export function createTool(server: McpServer, ctx: ToolContext): ToolFn {
  // One log line per tool call: name, grant, duration, outcome. Never arguments or amounts.
  return function tool<Shape extends z.ZodRawShape>(
    name: string,
    config: { description: string; inputSchema?: Shape; annotations: ToolAnnotations },
    fn: (args: z.objectOutputType<Shape, z.ZodTypeAny>) => Promise<unknown>
  ): void {
    const handler = async (args: z.objectOutputType<Shape, z.ZodTypeAny>): Promise<CallToolResult> => {
      const started = Date.now();
      try {
        const result = ok(await fn(args));
        ctx.log.info({ mcpTool: name, grantId: ctx.grantId, durationMs: Date.now() - started, ok: true }, 'mcp tool call');
        return result;
      } catch (e) {
        ctx.log.warn(
          {
            mcpTool: name,
            grantId: ctx.grantId,
            durationMs: Date.now() - started,
            ok: false,
            status: e instanceof ApiCallError ? e.status : undefined,
          },
          'mcp tool call'
        );
        return fail(e);
      }
    };
    // The SDK's overloads do not infer through a generic shape; the runtime contract is the same.
    (server.registerTool as any)(name, { ...config, inputSchema: config.inputSchema ?? {} }, handler);
  };
}
