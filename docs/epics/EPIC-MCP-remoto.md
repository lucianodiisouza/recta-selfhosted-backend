# EPIC-MCP: MCP remoto do Recta (api.recta.app/mcp + OAuth)

> Status: **em andamento**: fases 0 a 5 prontas e enviadas (2026-12-09), tudo desligado por `MCP_ENABLED` / `VITE_MCP_ENABLED`.

## Progresso

| Tarefa | Status |
|---|---|
| MCP-0.1 ADR | ✅ ADR-0011 no repo iOS (`docs/adr/0011-mcp-remoto-oauth.md`) |
| MCP-0.2 / 0.3 Dependências e env | ✅ (`@fastify/formbody` fixado na v7 por causa do Fastify 4; `MCP_ENABLED` começa desligado) |
| MCP-1.1 Schema + migration | ✅ `20261209120000_oauth_mcp` |
| MCP-1.2 Migration em produção | ✅ aplicada no Coolify em 2026-12-09 22:25 |
| MCP-1.3 Limpeza | ✅ no cron de recorrências |
| MCP-2.1 a 2.8 Servidor OAuth | ✅ `src/modules/oauth/`, teste de fluxo com banco |
| MCP-3.1 a 3.4 Auth da API | ✅ blocklist em `src/shared/auth/mcp-access-policy.ts`; uso MCP não sobrescreve a plataforma do app |
| MCP-4.1 a 4.5 Endpoint `/mcp` | ✅ `src/modules/mcp/`, 64 ferramentas (31 de leitura) em `tools.ts` + `tools-*.ts` por área; resposta JSON sem SSE |
| MCP-4.6 Cobertura completa da API | ✅ contas, cartão (fatura, pagamento), parcelas, relatórios, recorrências, orçamentos, plano do mês, metas, categorias, divisões, notificações, preferências. Fora de propósito: conta, login, convites e gestão da casa (blocklist) |
| MCP-5.1 a 5.4 Web | ✅ `/oauth/authorize`, Configurações › Integrações (atrás de `VITE_MCP_ENABLED`), página `/mcp` |
| MCP-6.1 Revisão de segurança | ✅ duas revisões independentes (OAuth; /mcp + web). Corrigidos: lote JSON-RPC e amplificação de chamadas internas (alto), reaprovação mantendo tokens antigos e limite de registro (médios), e 7 baixos |
| MCP-6.2 Logs e métricas | 🟡 log por ferramenta feito; faltam eventos de analytics no web |
| MCP-6.3 Privacidade e termos | ✅ (só pt-BR, as páginas não têm outros idiomas) |
| MCP-6.4 Excluir conta | ✅ cascade no schema |
| MCP-7.1 Teste local | ✅ (repetido com as 64 ferramentas: contas, 1 centavo criado e apagado, parcelado idempotente, pagar fatura, recorrência, orçamento, meta) fluxo completo com o cliente do SDK MCP contra backend local (descoberta, registro, consentimento, token, 16 ferramentas, idempotência, blocklist, somente leitura, desconectar, rotação e reuso de refresh) |
| MCP-7.2 Teste nos clientes reais | ⏳ `MCP_ENABLED=true` no Coolify desde 2026-12-09 (descoberta, registro e CORS conferidos em produção); `VITE_MCP_ENABLED=true` na Vercel (card de Integrações no ar, lista de conexões carregando com sessão real); ChatGPT desktop (modo Work, MCP próprio via Configurações › Plugins) testado em 2026-12-09: resumo do mês, lançar e apagar R$ 0,01, conta inexistente (400), e-mails de membros ocultos, desconectar no web (corta na hora), somente leitura (esconde as ferramentas de escrita). Correções que saíram do teste: `authorization_endpoint` na origem do emissor (`GET /oauth/authorize` redireciona pro web) e `recta_delete_bank_account`. Claude.ai web (conector personalizado) testado em 2026-12-09 com os mesmos casos: tudo ok, inclusive o card de reconectar depois de desconectar. Depois do teste, cada revogação passou a gravar o motivo (`revoked_reason`) e uma linha de log. ChatGPT web testado em 2026-12-09 no plano Go: Plugins › Add › Add custom MCP server, sem modo desenvolvedor; criou e apagou R$ 0,01, com o ChatGPT pedindo aprovação antes de cada escrita. Textos do card e de /mcp corrigidos nas 8 línguas. Cursor fica de fora (redirect `cursor://` recusado) e saiu da página |
| MCP-7.3 a 7.5 | ⏳ self-host, aposentar recta-mcp local, lançamento |

Pendências conhecidas:
- Redirects com esquema próprio (`cursor://...`) são recusados; Cursor pode precisar disso.
- No ChatGPT desktop o MCP só aparece no modo Work; no modo Chat ele não é oferecido.
- Commit no main (até de docs) redeploya o backend: um login OAuth no meio da troca de container falha.
- Revogar a sessão no Firebase não corta conexões MCP (só desconectar ou excluir a conta).
- Cache de token (30 s) é por processo: com mais de uma instância, revogação demora até 30 s nas outras.
- Backend não tem configuração de ESLint (`npm run lint` já falhava antes).
- Na Vercel, `VITE_API_BASE_URL` precisa ser `https://api.recta.app` para a URL do conector sair certa.
- Página `/mcp` fora do sitemap e sem link na landing até o lançamento.
> Repositórios: `backend/` (maior parte), `frontend/` (consentimento e Integrações), `recta-mcp/` (aposentar).

## Objetivo

Qualquer usuário do Recta cola `https://api.recta.app/mcp` em "Adicionar conector" (Claude.ai, Claude Desktop/Code, ChatGPT, Cursor...), entra com a conta do Recta, aprova e passa a conversar com os próprios dados: consultar saldos e transações, lançar gastos, importar extrato, recategorizar.

## Critérios de pronto do épico

- Conector funciona de ponta a ponta no Claude.ai (web e celular), Claude Code e ChatGPT, sem instalar nada.
- O usuário vê e revoga cada conexão em Ajustes > Integrações; revogar corta o acesso na hora.
- Nenhum token do Firebase sai do Recta: o conector recebe tokens próprios, com escopo e validade curta.
- Funciona igual no self-host (`AUTH_MODE=local`).
- Política de privacidade e termos atualizados; anúncio no #recta.

## Decisões de arquitetura (viram ADR na fase 0)

| Tema | Decisão | Por quê |
|---|---|---|
| Transporte | Streamable HTTP **stateless** em `POST /mcp` (sem sessão, um server+transport por request) | Coolify com uma instância, nada a guardar entre requests; GET/DELETE `/mcp` respondem 405 |
| Servidor de autorização | O **próprio backend** é o AS OAuth 2.1 (issuer = `https://api.recta.app`) | Firebase não é AS OAuth; o backend já conhece usuário e household; vale para self-host |
| Login/consentimento | Tela no web `www.recta.app/oauth/authorize`, reaproveitando o login atual | Sem segunda tela de login; Google e e-mail já funcionam lá |
| Clientes | Registro dinâmico (RFC 7591), clientes públicos, **PKCE S256 obrigatório** | É o que Claude e ChatGPT usam |
| Tokens | Opacos e aleatórios, prefixo `rmcp_at_` / `rmcp_rt_`, só o **SHA-256** no banco. Access 1 h, refresh 90 dias com rotação e detecção de reuso | Revogação imediata, nada sensível no banco |
| Escopos | `read` e `write` (write inclui read). Consentimento oferece "somente leitura" | Usuário pode dar só consulta pra IA |
| Execução das ferramentas | Cada ferramenta chama a API existente via `app.inject()` com o mesmo token MCP; o `authMiddleware` passa a aceitar tokens `rmcp_at_` | Reaproveita validação, autorização por household, formatos de resposta e testes que já existem; zero lógica de negócio duplicada |
| Ferramentas | Porte das 13 de `recta-mcp/src/server.js`; `recta_get` genérico vira ferramentas nomeadas | Superfície pública previsível |

## Fluxo

```
Cliente MCP ──POST /mcp (sem token)──▶ 401 + WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource"
Cliente ──GET /.well-known/oauth-protected-resource──▶ { resource, authorization_servers: [api.recta.app] }
Cliente ──GET /.well-known/oauth-authorization-server──▶ endpoints
Cliente ──POST /oauth/register──▶ client_id
Navegador ──▶ www.recta.app/oauth/authorize?client_id&redirect_uri&code_challenge&state&scope&resource
            (login se preciso) ──▶ tela "Claude quer acessar seu Recta" ──Permitir──▶ POST /oauth/authorize (token Firebase)
            ◀── { redirectTo: redirect_uri?code&state }
Cliente ──POST /oauth/token (code + code_verifier)──▶ access + refresh
Cliente ──POST /mcp (Bearer rmcp_at_...)──▶ ferramentas ──app.inject──▶ rotas REST existentes
```

---

## Fase 0: Preparação

### MCP-0.1 ADR do MCP remoto
- Escrever ADR-00xx com as decisões acima (onde ficam os ADRs hoje: repositório iOS, `docs/adr/`).
- **Pronto quando:** ADR commitado e linkado aqui.

### MCP-0.2 Dependências
- `backend`: adicionar `@modelcontextprotocol/sdk` (mesma versão do `recta-mcp`, ^1.32). Conferir compatibilidade com o `zod` 3.25 já instalado.
- Garantir `@fastify/formbody` registrado (o `/oauth/token` recebe `application/x-www-form-urlencoded`).
- **Pronto quando:** `npm run build` e `npm test` verdes.

### MCP-0.3 Variáveis de ambiente
- `PUBLIC_API_URL` (default `https://api.recta.app`): issuer e `resource`.
- `PUBLIC_WEB_URL` (default `https://www.recta.app`): `authorization_endpoint`.
- `MCP_ENABLED` (default `true`): liga/desliga `/mcp` e `/oauth/*` sem deploy de código.
- Documentar em `env.template` e no guia de self-host.
- **Pronto quando:** env.ts valida as três, self-host sem elas usa defaults coerentes.

---

## Fase 1: Modelo de dados

### MCP-1.1 Schema Prisma
Novas tabelas:
- `OAuthClient`: `id` (client_id aleatório), `name`, `redirectUris` (Json), `logoUri?`, `createdAt`, `lastUsedAt?`.
- `OAuthGrant` (a "conexão" que o usuário vê): `id`, `userId`, `clientId`, `scope`, `createdAt`, `lastUsedAt?`, `revokedAt?`.
- `OAuthCode`: `codeHash` (único), `grantId`, `redirectUri`, `codeChallenge`, `expiresAt` (10 min), `usedAt?`.
- `OAuthToken`: `tokenHash` (único), `grantId`, `kind` (ACCESS | REFRESH), `expiresAt`, `revokedAt?`, `replacedById?` (rotação), `createdAt`.
- Relações com `onDelete: Cascade` a partir de `User` (excluir conta apaga as conexões).
- **Pronto quando:** migration criada, `prisma generate` ok.

### MCP-1.2 Migration em produção
- Migration só cria tabelas (sem alterar existentes). Conferir que o deploy do Coolify aplica (`db:deploy:safe`).
- **Pronto quando:** tabelas existem no banco de produção após o deploy.

### MCP-1.3 Limpeza
- Job (junto do cron de recorrências) que apaga códigos expirados e tokens expirados/revogados há mais de 30 dias.
- **Pronto quando:** rodar o job localmente apaga só o que deve.

---

## Fase 2: Servidor OAuth 2.1 (`backend/src/modules/oauth/`)

### MCP-2.1 Utilitários de token
- `oauth-crypto.ts`: gerar token (32 bytes base64url + prefixo), hash SHA-256, comparação em tempo constante, verificação PKCE S256.
- Testes unitários (vetores do RFC 7636).

### MCP-2.2 Metadados
- `GET /.well-known/oauth-protected-resource` e `/.well-known/oauth-protected-resource/mcp` (RFC 9728): `resource`, `authorization_servers`, `scopes_supported`, `bearer_methods_supported: ["header"]`.
- `GET /.well-known/oauth-authorization-server` (RFC 8414): `issuer`, `authorization_endpoint` (web), `token_endpoint`, `registration_endpoint`, `revocation_endpoint`, `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code","refresh_token"]`, `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported: ["none"]`, `scopes_supported: ["read","write"]`.
- **Pronto quando:** MCP Inspector descobre os endpoints sozinho.

### MCP-2.3 Registro dinâmico `POST /oauth/register`
- Aceita `client_name`, `redirect_uris`, `logo_uri`. Responde 201 com `client_id`, `client_id_issued_at`, `token_endpoint_auth_method: "none"`.
- Validação de `redirect_uris`: `https://` qualquer host, ou `http://localhost` / `127.0.0.1` / `[::1]` (porta livre, RFC 8252). Rejeita fragmento, `javascript:`, etc.
- Rate limit próprio por IP (ex.: 10/hora). Nome limitado a 100 caracteres.
- **Pronto quando:** testes cobrem URIs válidas e inválidas.

### MCP-2.4 Autorização (lado API, chamada pelo web)
- `GET /oauth/authorize/info?client_id&redirect_uri&scope` (autenticado com Firebase/local): valida cliente e redirect, devolve nome do cliente, host do redirect, escopos pedidos.
- `POST /oauth/authorize` (autenticado): recebe `client_id, redirect_uri, code_challenge, code_challenge_method, scope, state, resource, decision`. Exige e-mail verificado (como o resto da API).
  - `allow`: cria/reaproveita `OAuthGrant`, cria `OAuthCode`, devolve `{ redirectTo }` com `code` e `state`.
  - `deny`: devolve `{ redirectTo }` com `error=access_denied`.
- Redirect inválido nunca é seguido (erro mostrado na tela, não redireciona).
- `resource`, se vier, tem que ser `${PUBLIC_API_URL}/mcp`.

### MCP-2.5 Token `POST /oauth/token`
- `authorization_code`: código existe, não usado, não expirado, mesmo `client_id` e `redirect_uri`, PKCE confere. Marca usado; reuso de código revoga os tokens daquele grant.
- `refresh_token`: rotação (o antigo é revogado e aponta pro novo); se um refresh já rotacionado for reapresentado, revoga o grant inteiro.
- Resposta `{ access_token, token_type: "Bearer", expires_in: 3600, refresh_token, scope }`, `Cache-Control: no-store`.
- Erros no formato RFC 6749 (`invalid_grant`, `invalid_client`, `unsupported_grant_type`...), status 400/401.
- Atualiza `lastUsedAt` do grant e do cliente.

### MCP-2.6 Revogação `POST /oauth/revoke` (RFC 7009)
- Aceita access ou refresh; sempre 200. Revogar o refresh revoga o grant.

### MCP-2.7 Conexões do usuário (para a tela Integrações)
- `GET /oauth/connections` (autenticado): lista grants ativos com nome do cliente, escopo, criado em, último uso.
- `DELETE /oauth/connections/:id`: marca `revokedAt` no grant e em todos os tokens.
- Entram no contrato da API (route-response-shapes test).

### MCP-2.8 Testes de integração
- Com `TEST_DATABASE_URL`: fluxo completo register → authorize → token → refresh → revoke, reuso de código, reuso de refresh, PKCE errado, redirect errado, grant revogado.

---

## Fase 3: Autenticação da API com token MCP

### MCP-3.1 `authMiddleware` aceita `rmcp_at_`
- Token com prefixo `rmcp_at_`: busca pelo hash, confere validade, grant não revogado; carrega o `User` e monta `AuthUser { uid: user.firebaseUid, email, emailVerified: true }`.
- Marca no request `authKind: 'mcp'`, `mcpScope`, `mcpGrantId`.
- Cache em memória curto (30 s) para não ir ao banco a cada chamada interna; revogação limpa o cache local.
- Funciona igual em `AUTH_MODE=firebase` e `local`.

### MCP-3.2 Escopo `read`
- Hook: request com `authKind === 'mcp'` e escopo só `read` só pode `GET`; outro método → 403 `insufficient_scope`.

### MCP-3.3 Rotas fora do alcance do token MCP
- Token MCP **não** pode: `/oauth/*` (gerir conexões), excluir/redefinir conta, sair de household, convites, `/auth/*`. Lista de bloqueio testada.

### MCP-3.4 Rate limit e telemetria
- `rateLimitKey`: token `rmcp_` vira bucket `mcp:<grantId>` (separado do uso dos apps); limite próprio `MCP_RATE_LIMIT_MAX` (ex.: 120/min). As chamadas internas via `inject` não contam (marcar e pular).
- `CLIENT_PLATFORMS` ganha `mcp`; `lastClientPlatform` passa a registrar uso.

---

## Fase 4: Endpoint MCP (`backend/src/modules/mcp/`)

### MCP-4.1 Transporte
- `POST /mcp`: sem token ou token inválido → 401 com `WWW-Authenticate: Bearer resource_metadata="<PUBLIC_API_URL>/.well-known/oauth-protected-resource"` (e `error="invalid_token"` quando houver token). Escopo insuficiente → 403 `insufficient_scope`.
- `McpServer` + `StreamableHTTPServerTransport({ sessionIdGenerator: undefined })` por request, `reply.hijack()`, passa `request.raw`, `reply.raw` e o body já parseado.
- `GET /mcp` e `DELETE /mcp` → 405.
- Helmet/compress não podem quebrar a resposta SSE (testar).
- `instructions` do servidor: resumo de como usar (contas, categorias, valores positivos, idempotência).

### MCP-4.2 Cliente interno
- `callApi(method, path, { query, body })` usando `app.inject` com `Authorization` do próprio request e `X-Client-Platform: mcp`. Mesmo tratamento de erro do `recta-mcp` (mensagem + detalhes).

### MCP-4.3 Ferramentas de leitura (escopo `read`)
- `recta_whoami`, `recta_list_households`, `recta_list_accounts`, `recta_list_categories`, `recta_list_transactions`, `recta_match_statement`.
- Novas no lugar do `recta_get`: `recta_dashboard_summary`, `recta_list_recurring`, `recta_list_budgets`, `recta_list_savings_goals`, `recta_financial_health` (/insights).
- Anotações `readOnlyHint: true`.

### MCP-4.4 Ferramentas de escrita (escopo `write`, só aparecem se o token tiver `write`)
- `recta_create_transactions` (lote, idempotente por `externalId` → `clientId` UUIDv5), `recta_create_transfer`, `recta_update_transactions`, `recta_delete_transaction`, `recta_create_category`.
- Descrições avisam que pago/valor/conta mexem no saldo; delete com `destructiveHint: true`.
- Limite de itens por chamada (ex.: 200) para não estourar rate limit interno.

### MCP-4.5 Testes
- Unitários por ferramenta com `inject` mockado; integração `initialize` → `tools/list` → `tools/call` com token real no banco de teste.
- Escopo `read` não lista ferramentas de escrita.

---

## Fase 5: Web (`frontend/`)

### MCP-5.1 Rota `/oauth/authorize`
- Rota pública que, sem sessão, guarda a URL completa (query inclusa) no `sessionStorage` e manda pro `/login`; `postLoginPath()` volta pra ela (mesmo padrão do `pendingJoin`).
- Com sessão: chama `GET /oauth/authorize/info`; erro → tela de erro sem redirecionar.

### MCP-5.2 Tela de consentimento
- Cabeçalho com nome do cliente e host do redirect ("Claude quer acessar sua conta do Recta").
- O que poderá fazer: ver contas, transações, orçamentos; criar e editar transações (se `write`).
- Opção "Somente leitura" (força escopo `read`).
- E-mail da conta logada e "Trocar de conta".
- Botões Permitir / Cancelar → `POST /oauth/authorize` → `window.location.assign(redirectTo)`.
- Visual do design rework (tokens, ui kit), sem travessão em texto visível, i18n nos 8 idiomas.

### MCP-5.3 Ajustes > Integrações
- Card novo em Ajustes: URL do conector com botão copiar, passo a passo curto (Claude, ChatGPT), link para a página de ajuda.
- Lista de conexões (`GET /oauth/connections`): nome, escopo, conectado em, último uso, botão Desconectar com confirmação.

### MCP-5.4 Página de ajuda / landing
- Seção ou página `/mcp` (ou dentro do Support) explicando o que é, como conectar em cada cliente, exemplos de pedidos, privacidade. Meta de SEO em `src/seo/pageMeta.ts`.

---

## Fase 6: Segurança, privacidade e operação

### MCP-6.1 Revisão de segurança
- Checklist: PKCE obrigatório, redirect exato (exceto porta loopback), códigos uso único, rotação de refresh com detecção de reuso, tokens só como hash, `no-store`, nada de token em log (conferir `request-log.ts`), CORS de `/oauth/token` e `/mcp` liberado sem credenciais (clientes web como Inspector).
- Rodar `/security-review` no diff.

### MCP-6.2 Logs e métricas
- Log por chamada de ferramenta: nome, grant, duração, erro (sem argumentos nem valores).
- Evento de analytics no web ao conectar e desconectar (nada de conteúdo financeiro, conforme regras do analytics).

### MCP-6.3 Privacidade e termos
- Política: dados vão para o provedor de IA que o usuário conectar, por escolha dele; como revogar; o Recta não treina nada.
- Termos: uso via integrações de terceiros.

### MCP-6.4 Excluir conta
- Exclusão de conta apaga grants/tokens (cascade) e isso está no texto de exclusão.

---

## Fase 7: Compatibilidade e lançamento

### MCP-7.1 Teste local
- Backend local + MCP Inspector (`npx @modelcontextprotocol/inspector`) contra `http://localhost:3000/mcp`: fluxo OAuth completo e todas as ferramentas.

### MCP-7.2 Teste nos clientes reais (produção, com `MCP_ENABLED` só para mim primeiro)
- Claude.ai web (conector personalizado), Claude no celular, Claude Code (`claude mcp add --transport http recta https://api.recta.app/mcp`), ChatGPT (conectores/modo desenvolvedor), Cursor.
- Cenários: listar contas, importar um CSV de extrato, recategorizar, conexão somente leitura tentando escrever, desconectar no web e ver o cliente perder acesso.
- Opcional na fase: allowlist de e-mails (`MCP_ALLOWED_EMAILS`) para beta fechado.

### MCP-7.3 Self-host
- Testar com `AUTH_MODE=local` em Docker; documentar `PUBLIC_API_URL`/`PUBLIC_WEB_URL` no guia de self-host e sincronizar os mirrors.

### MCP-7.4 Aposentar o `recta-mcp` local
- Trocar o `recta` do Claude Code (escopo de usuário) para o remoto.
- Mover a lógica de importação de extrato (instruções de uso) para as `instructions` do servidor remoto.
- Arquivar `recta-mcp/` e atualizar a memória `recta-mcp`.

### MCP-7.5 Lançamento
- Remover allowlist, anunciar no #recta (changelog), card de "Novidade" no web.
- Opcional depois: submeter ao diretório de conectores da Anthropic e ao da OpenAI.

---

## Ordem e estimativa

| Fase | Depende de | Estimativa |
|---|---|---|
| 0 Preparação | | 0,5 dia |
| 1 Modelo de dados | 0 | 0,5 dia |
| 2 OAuth | 1 | 1,5 dia |
| 3 Auth da API | 2.1 | 0,5 dia |
| 4 Endpoint MCP | 3 | 1 dia |
| 5 Web | 2.4, 2.7 | 1 dia (pode andar junto com a 4) |
| 6 Segurança/privacidade | 2–5 | 0,5 dia |
| 7 Compatibilidade e lançamento | tudo | 1 dia |

**Total: ~6 dias de trabalho.** Caminho crítico: 0 → 1 → 2 → 3 → 4 → 7. A fase 5 pode ser feita em paralelo com a 4.

## Fora do escopo (próximos épicos)

- Ferramentas de planejamento (criar orçamento, metas, recorrências) e household (convites).
- Prompts/resources MCP (ex.: "resumo do mês" como prompt pronto).
- Widgets/apps visuais dentro do ChatGPT/Claude.
- Assinatura/limite por plano.
