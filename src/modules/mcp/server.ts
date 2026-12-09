import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerRectaTools, MAX_BATCH_ITEMS, type ToolContext } from './tools.js';

export const MCP_SERVER_NAME = 'recta';
export const MCP_SERVER_VERSION = '1.0.0';

/** Short usage guide sent to the client on initialize (MCP `instructions`). */
export const MCP_INSTRUCTIONS = [
  'Recta: finanças pessoais e da casa. Valores em BRL.',
  '1. Comece por recta_list_households e recta_list_accounts: os ids de casa (householdId) e de conta (accountId) vêm daí. Sem householdId, as ferramentas usam a casa pessoal.',
  '2. Valores são sempre positivos. Quem decide se é receita ou despesa é a categoria (categoryName): categoria do sistema (ex.: FOOD, SALARY) ou CUSTOM:<id> de recta_list_categories.',
  '3. Movimentação entre contas do próprio usuário é transferência (recta_create_transfer), não receita nem despesa.',
  '4. Use externalId estável em cada lançamento importado: vira clientId e repetir a importação não duplica nada.',
  `5. Importar extrato: recta_match_statement com as linhas do extrato; lance só as que vierem em missing (recta_create_transactions, até ${MAX_BATCH_ITEMS} por chamada, dryRun antes); as de pendingMatches já existem como não pagas, então marque como pagas com recta_update_transactions paid=true.`,
  '6. paid=true mexe no saldo da conta. Apagar ou desfazer (ferramentas recta_delete_*, recta_undo_card_payment, recta_apply_month_plan) não tem volta: confirme com o usuário antes.',
  '7. Cartão de crédito: a dívida é saldo positivo. Fatura em recta_get_card_invoice, pagamento em recta_pay_card_invoice, compra parcelada em recta_create_installment_purchase (não lance as parcelas uma a uma).',
  '8. Relatórios e planejamento: recta_report_summary, recta_report_by_category e recta_monthly_recap para análises; orçamentos, plano do mês, recorrências e metas têm ferramentas próprias (recta_*_budget, recta_get_month_plan, recta_*_recurring, recta_*_savings_goal).',
  '9. Cada chamada tem um limite de consultas internas: para períodos longos, divida o pedido em partes.',
  'Se as ferramentas de escrita não aparecerem, a conexão foi autorizada só para leitura.',
].join('\n');

/** One stateless MCP server per /mcp request, with the tools allowed by the connection's scopes. */
export function createMcpServer(ctx: ToolContext): McpServer {
  const server = new McpServer(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    { instructions: MCP_INSTRUCTIONS }
  );
  registerRectaTools(server, ctx);
  return server;
}
