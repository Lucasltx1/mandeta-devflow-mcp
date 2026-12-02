# Mandeta DevFlow MCP

Servidor **MCP (Model Context Protocol)** remoto na **Cloudflare Edge** evoluindo o `devflow` para orquestração multiagente conectado a **1 repositório no GitHub** (leitura + escrita protegida), com busca semântica no **Cloudflare Vectorize**, memória compartilhada (**ADRs**, armadilhas, convenções), **locks e handoffs atômicos** via Durable Object, **login no painel com GitHub (conta única)** e **comandos em linguagem padrão**.

---

## Uso rápido (instância em produção)

- **Painel web:** https://mandeta-devflow-mcp.mandetalucas.workers.dev
- **Endpoint MCP:** `https://mandeta-devflow-mcp.mandetalucas.workers.dev/mcp`
- **Webhook do GitHub:** `https://mandeta-devflow-mcp.mandetalucas.workers.dev/webhooks/github`

Tudo roda na Cloudflare. Não é preciso rodar nada localmente para usar o painel ou o MCP.

### Entrar no painel (qualquer computador)

1. Abra https://mandeta-devflow-mcp.mandetalucas.workers.dev.
2. Clique em **Entrar com GitHub** e autorize. Só a conta GitHub configurada em `ALLOWED_GITHUB_USER_ID` é aceita.
3. A sessão fica salva por 30 dias naquele navegador.
4. Se o GitHub estiver indisponível, use **Acesso de emergência**: e-mail autorizado + `PANEL_MASTER_KEY`.

### Conectar o MCP no Claude Code (uma vez por computador)

O login do painel **não** configura o MCP: o Claude se autentica no `/mcp` com o `MCP_AUTH_TOKEN`, separadamente, em cada máquina.

1. Instale o Claude Code no computador.
2. Tenha em mãos o `MCP_AUTH_TOKEN`. Guarde-o num gerenciador de senhas; nunca o envie por chat ou e-mail nem o commite.
3. Rode uma vez:
   ```bash
   claude mcp add --transport http --scope user devflow-cloud https://mandeta-devflow-mcp.mandetalucas.workers.dev/mcp --header "Authorization: Bearer <MCP_AUTH_TOKEN>"
   ```
4. Confira com `claude mcp list`: `devflow-cloud` deve aparecer como `✔ Connected`.
5. Para remover: `claude mcp remove devflow-cloud --scope user`.

> Claude Desktop / claude.ai: a tela de conector personalizado costuma exigir OAuth e não aceitar token fixo no cabeçalho, então hoje o caminho suportado é o Claude Code (ou um cliente que aceite cabeçalho `Authorization`).

---

## Arquitetura

- **Worker (`src/index.ts`)**: roteia `/mcp` (Streamable HTTP stateless), `/webhooks/github`, `/api/*` e serve o painel web estático (`public/`) via Workers Assets (`ASSETS`).
- **Durable Object (`AgentCoordinatorDO`)**: serializa `claim_task`, `heartbeat_task`, expiração automática de leases e locks lógicos de arquivos (`acquire_file_lock` / `release_file_lock`).
- **Cloudflare D1 (`DB`)**: armazena projetos, tarefas, histórico de handoffs, perfis/cotas de agentes, memórias/ADRs, arquivos indexados (`blob_sha`) e `sync_runs`.
- **Cloudflare Vectorize (`VECTORIZE`) + Workers AI (`AI`)**: embeddings `@cf/baai/bge-m3` (1024 dimensões, métrica `cosine`) segmentados por metadado `scope` (`repo-code` e `agent-memory`).
- **Cloudflare Queues (`INDEX_QUEUE`)**: reindexação incremental e completa assíncrona respeitando denylist rígida (nunca indexa `.env*`, `*.pem`, `*.key`, `secrets/`, `node_modules/`, `dist/`, `.git/`, binários).

---

## Pré-requisitos e Setup na Cloudflare

### 1. Instalar dependências
```bash
npm install
```

### 2. Criar recursos na Cloudflare
```bash
# 1) Banco D1
npx wrangler d1 create mandeta-devflow-db
# Copie o database_id retornado para wrangler.jsonc -> d1_databases[0].database_id

# 2) Aplicar migrações (local e remoto)
npm run db:migrate:local
npm run db:migrate:remote

# 3) Índice Vectorize (1024 dims / cosine para @cf/baai/bge-m3)
npx wrangler vectorize create mandeta-devflow-index --dimensions=1024 --metric=cosine

# 4) Índices de metadados (OBRIGATÓRIO criar antes de inserir vetores)
npx wrangler vectorize create-metadata-index mandeta-devflow-index --property-name=scope --type=string
npx wrangler vectorize create-metadata-index mandeta-devflow-index --property-name=category --type=string
npx wrangler vectorize create-metadata-index mandeta-devflow-index --property-name=project_id --type=number

# 5) Fila de indexação
npx wrangler queues create mandeta-devflow-index-queue
```

### 3. Configurar variáveis (`wrangler.jsonc`) e Secrets
Em `wrangler.jsonc` (`vars`):
- `ALLOWED_USER_EMAIL`: seu único e-mail autorizado a acessar o painel web.
- `GITHUB_REPO_OWNER`: dono/organização do repositório GitHub.
- `GITHUB_REPO_NAME`: nome do repositório GitHub.
- `GITHUB_DEFAULT_BRANCH`: branch padrão protegida (ex.: `main`).
- `CF_ACCESS_TEAM_DOMAIN` e `CF_ACCESS_AUD`: preenchidos quando usar Cloudflare Access na frente do Worker.

Em produção (via `wrangler secret put`) ou localmente em `.dev.vars` (nunca commitar `.dev.vars`!):
- `MCP_AUTH_TOKEN`: token Bearer (>= 32 caracteres) usado pelo cliente MCP (`/mcp`).
- `SESSION_SECRET`: segredo HMAC-SHA256 (>= 32 caracteres) para o cookie persistente de 30 dias.
- `PANEL_MASTER_KEY`: chave mestra (>= 32 caracteres) para o fallback de login único sem Cloudflare Access.
- `GITHUB_TOKEN`: Personal Access Token / Fine-grained token com leitura/escrita no repositório alvo.
- `GITHUB_WEBHOOK_SECRET`: segredo HMAC-SHA256 configurado no webhook do GitHub.

---

## Login do Painel (GitHub + alternativas, sessão de 30 dias)

Não existe tela nem endpoint de cadastro de novos usuários. Todas as formas abaixo emitem o mesmo cookie `__Host-devflow_session` (`HttpOnly; Secure; SameSite=Lax`, HMAC-SHA256, 30 dias).

0. **Login com GitHub (padrão do painel)**:
   - Crie um **OAuth App** em GitHub → Settings → Developer settings → OAuth Apps, com *Authorization callback URL* = `https://<seu-worker>/api/auth/github/callback`.
   - Em `wrangler.jsonc`: `GITHUB_OAUTH_CLIENT_ID` = Client ID e `ALLOWED_GITHUB_USER_ID` = id numérico da sua conta (`gh api user --jq .id`). O id é usado em vez do login porque nunca muda nem é reaproveitado.
   - Secret: `npx wrangler secret put GITHUB_OAUTH_CLIENT_SECRET`.
   - Qualquer outra conta do GitHub é recusada (`/?auth_error=forbidden`). O token do GitHub é usado uma vez para ler `/user` e descartado.

1. **Cloudflare Access / Zero Trust (opcional)**:
   - Crie uma aplicação *Self-hosted* no **Cloudflare Zero Trust → Access → Applications** apontando para a URL do Worker.
   - Adicione uma política **Allow** restrita exclusivamente a `Emails` = seu `ALLOWED_USER_EMAIL`.
   - Preencha `CF_ACCESS_TEAM_DOMAIN` (ex.: `seutime.cloudflareaccess.com`) e `CF_ACCESS_AUD` (Application Audience Tag) em `wrangler.jsonc`.
   - O Worker valida a assinatura RS256 de `Cf-Access-Jwt-Assertion` via JWKS e bloqueia qualquer e-mail diferente de `ALLOWED_USER_EMAIL` com `HTTP 403`.
2. **Acesso de emergência (chave mestra)**:
   - No painel, abra "Acesso de emergência" e informe `ALLOWED_USER_EMAIL` + `PANEL_MASTER_KEY`.
   - O servidor emite o cookie `__Host-devflow_session` (`HttpOnly; Secure; SameSite=Lax`, assinado via HMAC-SHA256) válido por **30 dias**, sem pedir login a cada acesso.

---

## Webhook do GitHub

No repositório alvo em **Settings → Webhooks → Add webhook**:
- **Payload URL**: `https://<seu-worker>.workers.dev/webhooks/github`
- **Content type**: `application/json`
- **Secret**: mesmo valor de `GITHUB_WEBHOOK_SECRET`
- **Events**: `Just the push event`

Cada `push` na branch padrão valida `X-Hub-Signature-256` e enfileira apenas os arquivos adicionados/modificados/removidos na `INDEX_QUEUE`.

---

## Configuração no Claude (MCP Remoto)

Para a instância em produção, siga [Conectar o MCP no Claude Code](#conectar-o-mcp-no-claude-code-uma-vez-por-computador). Em uma instalação própria, configure o servidor MCP apontando para `/mcp` com `Authorization: Bearer <MCP_AUTH_TOKEN>` (ou `Cf-Access-Client-Id` + `Cf-Access-Client-Secret` de Service Token do Cloudflare Access):

```json
{
  "mcpServers": {
    "mandeta-devflow": {
      "type": "http",
      "url": "https://<seu-worker>.workers.dev/mcp",
      "headers": {
        "Authorization": "Bearer SEU_MCP_AUTH_TOKEN"
      }
    }
  }
}
```

### Ferramentas & Prompts disponíveis no `/mcp`
- **Linguagem padrão**: `command` + Prompts (`resumo-projeto`, `redistribuir-ia`, `handoff-subagente`, `buscar-contexto`)
- **Fluxo multiagente**: `create_project`, `project_status`, `claim_task`, `heartbeat_task`, `handoff_task`, `complete_task`, `update_task`
- **Coordenação & Contexto**: `acquire_file_lock`, `release_file_lock`, `set_agent_quota`, `rebalance_tasks`, `get_context_pack`
- **Memória compartilhada**: `save_memory`, `query_memory`
- **GitHub & Vectorize**: `semantic_search`, `get_tree`, `get_file`, `search_code`, `recent_commits`, `list_pull_requests`, `get_pr_diff`, `trigger_reindex`, `index_status`
- **Escrita protegida (bloqueada na branch padrão)**: `create_branch`, `commit_files`, `open_pull_request`, `comment_pr`

---

## Comandos em Linguagem Padrão

Tanto na tool MCP `command` quanto na barra superior do painel (`Ctrl+K`), você pode enviar frases simples:
- `"o que falta fazer?"` → resumo e próximas tarefas
- `"codex sem token, passa tudo para o claude"` → preview de confirmação e redistribuição em 1 clique
- `"busca onde valida webhook"` → busca semântica no Vectorize (`repo-code`)
- `"salva ADR: usar D1 para estado relacional"` → grava e vetoriza em `agent-memory`
- `"quais ADRs sobre autenticação?"` → consulta semântica em `memories`
- `"reindexar repositório"` / `"reindexar completo"` → enfileira sincronização com o GitHub
- `"contexto para claude tarefa 3"` → monta Context Pack dentro do orçamento de tokens

---

## Desenvolvimento, Testes e Deploy

```bash
npm run typecheck          # tsc --noEmit
npm test                   # vitest run
npm run dev                # npx wrangler dev (conecta AI remoto; requer login Cloudflare)
npx wrangler dev --local   # dev 100% offline (D1/DO/Queue/Assets locais, sem AI/Vectorize)
npm run deploy             # npx wrangler deploy
```
