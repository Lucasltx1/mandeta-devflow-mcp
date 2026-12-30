# Mandeta DevFlow MCP

Servidor **MCP (Model Context Protocol)** remoto na **Cloudflare Edge** que evolui o `devflow` para orquestração multiagente (Antigravity, Codex, Claude e subagentes) conectada a **1 repositório no GitHub** (leitura + escrita protegida). Inclui busca semântica no **Cloudflare Vectorize**, memória compartilhada (**ADRs**, armadilhas, convenções), **locks e handoffs atômicos** via Durable Object e **comandos em linguagem padrão**.

Não há site nem painel web: tudo é feito pelas ferramentas MCP, direto do cliente de IA (Claude Code, Codex, Antigravity). Para operar o fluxo V3 em produção, veja o [Guia de Operação do V3](docs/V3_OPERATIONS.md).

---

## Uso rápido (instância em produção)

- **Endpoint MCP:** `https://mandeta-devflow-mcp.mandetalucas.workers.dev/mcp`
- **Webhook do GitHub:** `https://mandeta-devflow-mcp.mandetalucas.workers.dev/webhooks/github`

- **Painel e API do super-ai:** `/superai` (painel) e `/superai/api/*`, com a mesma autenticação do `/mcp`; aprovar ou rejeitar escalonamentos e cadastrar fontes exige credencial de operador.

Qualquer outro caminho responde `404`. Tudo roda na Cloudflare; não é preciso rodar nada localmente.

### Conectar uma IA ao MCP (uma vez por computador)

Sem `MCP_AGENT_TOKENS`, toda IA se autentica no `/mcp` com o mesmo `MCP_AUTH_TOKEN` (veja [Onde encontrar cada item](#onde-encontrar-cada-item)). Guarde-o num gerenciador de senhas; nunca o envie por chat ou e-mail nem o commite.

**Um token por família de agente (recomendado)**

Configure o segredo opcional `MCP_AGENT_TOKENS` com um JSON `{"claude": "<token>", "codex": "<token>"}`
(tokens de 32+ caracteres, distintos entre si e do `MCP_AUTH_TOKEN`). Cada IA usa o token da própria família:
ela só consegue agir como essa família (e seus subagentes) e não acessa as tools de operador
(`set_agent_tier`, `set_agent_quota`, `configure_agent_profile`, `rebalance_tasks`, `update_task`, `trigger_reindex`).
Com isso uma IA não aprova a própria tarefa nem se promove. Guarde o `MCP_AUTH_TOKEN` só para você (operador).

**Acesso de consulta para clientes externos**

Configure um segredo opcional `MCP_READ_ONLY_TOKEN`, distinto do `MCP_AUTH_TOKEN`.
Esse token só disponibiliza `project_status` e `index_status`. Reserve-o para clientes
autorizados a ler o estado do workflow e use uma credencial própria para o acesso administrativo.

**Claude Code**
```bash
claude mcp add --transport http --scope user devflow-cloud https://mandeta-devflow-mcp.mandetalucas.workers.dev/mcp --header "Authorization: Bearer <MCP_AUTH_TOKEN>"
```
Confira com `claude mcp list` (`devflow-cloud` deve aparecer como `✔ Connected`). Para remover: `claude mcp remove devflow-cloud --scope user`.

**Codex CLI** (`~/.codex/config.toml`; o formato pode variar conforme a versão do Codex)
```toml
[mcp_servers.devflow-cloud]
url = "https://mandeta-devflow-mcp.mandetalucas.workers.dev/mcp"
bearer_token_env_var = "DEVFLOW_MCP_TOKEN"
```
Defina a variável de ambiente `DEVFLOW_MCP_TOKEN` com o valor do `MCP_AUTH_TOKEN`.

**Antigravity e outros clientes MCP**: cadastre um servidor MCP remoto (HTTP) com a URL do `/mcp` e o cabeçalho `Authorization: Bearer <MCP_AUTH_TOKEN>`. Formato genérico:
```json
{
  "mcpServers": {
    "devflow-cloud": {
      "type": "http",
      "url": "https://mandeta-devflow-mcp.mandetalucas.workers.dev/mcp",
      "headers": { "Authorization": "Bearer <MCP_AUTH_TOKEN>" }
    }
  }
}
```

> Claude Desktop / claude.ai: a tela de conector personalizado costuma exigir OAuth e não aceita token fixo no cabeçalho. Hoje o caminho suportado é um cliente que aceite o cabeçalho `Authorization`.

#### Agentes em `probation` (v2)
Aprovados na pesquisa da tarefa 16 (ver `docs/DECISIONS.md`, 2026-12-03). Entram só com tarefas leves e sempre revisados por `claude` ou `codex`. Em toda tool que pede `agent`, cada um usa o próprio `agent_id`. Nos exemplos, o token vem da variável de ambiente `DEVFLOW_MCP_TOKEN`; não cole o valor em arquivo versionado.

**Grok Build** (`agent_id`: `grok`). As aspas simples deixam o Grok expandir a variável ao carregar a configuração, fora do histórico do shell:
```bash
grok mcp add --transport http devflow-cloud https://mandeta-devflow-mcp.mandetalucas.workers.dev/mcp --header 'Authorization: Bearer ${DEVFLOW_MCP_TOKEN}'
grok mcp list
```

**DeepSeek Harness** (`agent_id`: `deepseek`). Use o plugin oficial `@deepseek-ai/dsh-mcp-client`. Linha de servidor conforme o README do plugin:
```yaml
transport: streamable-http
url: https://mandeta-devflow-mcp.mandetalucas.workers.dev/mcp
headers:
  Authorization: !!js '`Bearer ${process.env.DEVFLOW_MCP_TOKEN}`'
```
O DSH está em *developer preview*, com mudanças incompatíveis anunciadas. Confira o README do plugin a cada atualização.

**Qwen Code** (`agent_id`: `qwen`). A documentação não mostra variável de ambiente em `headers`, então o token fica gravado nas configurações do usuário do Qwen. Mantenha esse arquivo fora de qualquer repositório.
```bash
qwen mcp add --transport http devflow-cloud https://mandeta-devflow-mcp.mandetalucas.workers.dev/mcp --header "Authorization: Bearer <MCP_AUTH_TOKEN>"
```

**Kimi Code CLI** (`agent_id`: `kimi`). Use o Kimi Code; o antigo `kimi-cli` foi arquivado. Na configuração MCP, ou por `/mcp-config`:
```json
{ "mcpServers": { "devflow-cloud": { "url": "https://mandeta-devflow-mcp.mandetalucas.workers.dev/mcp", "bearerTokenEnvVar": "DEVFLOW_MCP_TOKEN" } } }
```

**GitHub Copilot CLI** (`agent_id`: `copilot`). Use a configuração de sessão e o fluxo de ativação em [GitHub Copilot no DevFlow Cloud](cloud-agents/copilot/README.md).

### Fluxo de trabalho pelo MCP

1. **Criar o projeto**: peça a uma IA conectada para chamar `create_project` com `slug`, `name`, `spec_md` e a lista de `tasks` (cada uma com `assignee`, `kind`, `depends_on`, `files`, `acceptance`).
2. **Acompanhar**: `project_status`, ou `command` com "o que falta fazer?".
3. **Executar**: cada IA chama `claim_task` (lease com TTL), renova com `heartbeat_task`, trava arquivos com `acquire_file_lock`, pede contexto com `get_context_pack` e encerra com `complete_task`, ou passa adiante com `handoff_task`.
4. **Quando uma IA fica sem tokens**: se ela mandou `checkpoint` no `heartbeat_task` (passo, decisões, arquivos, próximo passo, branch/SHA), basta o lease expirar: o servidor devolve a tarefa, grava o handoff a partir do último checkpoint, marca a família do agente como `throttled` e reatribui a quem pode pegá-la. O novo agente recebe checkpoint e handoff no `claim_task` e no `get_context_pack`. Se o agente ou o runner ainda conseguir avisar, `report_quota_exhausted` (ou `POST /api/agents/:id/quota-exhausted`) faz isso na hora. Para o operador agir antes, `command` com "codex sem token, passa tudo para o claude" (devolve um preview; confirme com `confirm=true`), ou `set_agent_quota` + `rebalance_tasks`.
5. **Escrever no GitHub**: `create_branch` → `commit_files` → `open_pull_request`. A escrita direta na branch padrão é recusada.

### Onde encontrar cada item

> **Os secrets da Cloudflare não podem ser lidos de volta.** O dashboard e o `wrangler` mostram só os **nomes** (Cloudflare → Workers & Pages → `mandeta-devflow-mcp` → Settings → Variables and Secrets, ou `npx wrangler secret list`). Os valores gerados no setup ficam **somente** no arquivo local de credenciais do computador onde o setup foi feito: `C:\Users\<usuario>\.devflow\mandeta-devflow-mcp.credentials.json` (no PowerShell: `notepad "$env:USERPROFILE\.devflow\mandeta-devflow-mcp.credentials.json"`). Copie-os para um gerenciador de senhas.

| Item | Para que serve | Onde encontrar |
|---|---|---|
| URL do `/mcp` | Conectar as IAs | Topo deste README, ou Cloudflare → Workers & Pages → `mandeta-devflow-mcp` (*Domains & Routes*) |
| `MCP_AUTH_TOKEN` | Autenticar as IAs no `/mcp` | Arquivo de credenciais, chave `MCP_AUTH_TOKEN` |
| `ALLOWED_USER_EMAIL` | Única identidade aceita via Cloudflare Access | `wrangler.jsonc` → `vars` |
| `GITHUB_WEBHOOK_SECRET` | Assinatura do webhook | Arquivo de credenciais. No GitHub: repositório → Settings → Webhooks (o campo fica oculto depois de salvo) |
| `GITHUB_TOKEN` | Worker ler/escrever no repositório | Secret da Cloudflare. Para criar um novo: GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens |
| Config do MCP no Claude Code | Saber se está conectado | `claude mcp list` (salva em `~/.claude.json`) |
| Logs de produção | Diagnosticar erros | `npx wrangler tail` ou Cloudflare → Workers & Pages → `mandeta-devflow-mcp` → Logs |

**Perdeu um valor?** Gere outro e grave no Worker com `npx wrangler secret put <NOME>`, colando o valor quando pedido (nunca na própria linha de comando). Exemplo para um novo `MCP_AUTH_TOKEN`: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`. Um novo `GITHUB_WEBHOOK_SECRET` precisa ser colado também no webhook do GitHub.

> **Trocar o `MCP_AUTH_TOKEN` derruba todos os computadores de uma vez**: o token antigo deixa de valer no mesmo instante, e cada IA em cada computador passa a receber `401` até ser reconfigurada com o novo valor (no Claude Code: `claude mcp remove devflow-cloud --scope user` e de novo o `claude mcp add ...`).

### Usar em outro computador

**Só usar o MCP (o caso comum).** Não precisa clonar o repositório nem ter conta na Cloudflare.
1. Pegue o `MCP_AUTH_TOKEN` no seu gerenciador de senhas. O arquivo de credenciais existe **apenas** no computador onde o setup foi feito e a Cloudflare não devolve o valor; se ele não estiver no gerenciador, copie-o daquele computador por um meio seguro (nunca por chat ou e-mail) ou gere um novo (veja o aviso acima).
2. Instale o cliente de IA (Claude Code, Codex ou Antigravity) e conecte-o seguindo [Conectar uma IA ao MCP](#conectar-uma-ia-ao-mcp-uma-vez-por-computador).
3. Teste: no Claude Code, `claude mcp list` deve mostrar `devflow-cloud ✔ Connected`; peça "rode `index_status` no devflow-cloud" para confirmar a resposta da nuvem.

**Administrar a Cloudflare (deploy, logs, secrets).** Só é necessário para mudar o servidor.
1. Instale Node.js (LTS) e Git, depois clone e instale:
   ```bash
   git clone https://github.com/Lucasltx1/mandeta-devflow-mcp.git
   cd mandeta-devflow-mcp
   npm install
   ```
   O repositório é privado: autentique o Git antes (ex.: `gh auth login`).
2. Entre na conta Cloudflare dona do Worker: `npx wrangler login` (abre o navegador). Confira com `npx wrangler whoami`.
3. Comandos úteis:
   ```bash
   npx wrangler secret list     # nomes dos secrets (os valores não são exibidos)
   npx wrangler tail            # logs de produção em tempo real
   npm test                     # rodar os testes antes de publicar
   npm run deploy               # publicar a versão local
   ```
4. Não é preciso criar `.dev.vars` para publicar: os secrets já estão no Worker. Ele só é necessário para `npm run dev` local, com valores de teste.

---

## Arquitetura

- **Worker (`src/index.ts`)**: roteia `/mcp` (Streamable HTTP stateless), `/webhooks/github` e `/superai` (painel e API do super-ai, `src/superai/routes.ts`); qualquer outro caminho devolve `404`. Também executa o ciclo 24/7 do super-ai pelo Cron Trigger (`src/superai/cycle.ts`).
- **Durable Object (`AgentCoordinatorDO`)**: serializa `claim_task`, `heartbeat_task`, a expiração automática de leases e os locks lógicos de arquivos (`acquire_file_lock` / `release_file_lock`).
- **Cloudflare D1 (`DB`)**: projetos, tarefas, histórico de handoffs, perfis/cotas de agentes, memórias/ADRs, arquivos indexados (`blob_sha`) e `sync_runs`.
- **Cloudflare Vectorize (`VECTORIZE`) + Workers AI (`AI`)**: embeddings `@cf/baai/bge-m3` (1024 dimensões, métrica `cosine`) segmentados pelo metadado `scope` (`repo-code` e `agent-memory`). O comando em linguagem padrão usa `@cf/meta/llama-3.3-70b-instruct-fp8-fast` como fallback (o mesmo modelo do gateway super-ai).
- **Cloudflare Queues (`INDEX_QUEUE`)**: reindexação incremental e completa assíncrona, com denylist rígida (nunca indexa `.env*`, `*.pem`, `*.key`, `secrets/`, `node_modules/`, `dist/`, `.git/`, binários).

---

## Setup na Cloudflare (instalação própria)

> Para configurar o roteamento V3 (`V3_ROUTING_CONFIG`), consulte [docs/V3_ROUTING_CONFIG.md](docs/V3_ROUTING_CONFIG.md).

### 1. Instalar dependências
```bash
npm install
```

### 2. Criar recursos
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

### 3. Variáveis (`wrangler.jsonc`) e secrets
Em `wrangler.jsonc` (`vars`):
- `ALLOWED_USER_EMAIL`: única identidade aceita quando o `/mcp` é acessado via Cloudflare Access.
- `GITHUB_REPO_OWNER`, `GITHUB_REPO_NAME`: repositório alvo.
- `GITHUB_DEFAULT_BRANCH`: branch padrão protegida (ex.: `main`).
- `CF_ACCESS_TEAM_DOMAIN` e `CF_ACCESS_AUD`: preencha só se usar Cloudflare Access na frente do Worker.

Em produção (via `wrangler secret put`) ou localmente em `.dev.vars` (nunca commite `.dev.vars`):
- `MCP_AUTH_TOKEN`: token Bearer (>= 32 caracteres) usado pelas IAs no `/mcp`.
- `GITHUB_TOKEN`: fine-grained token com leitura/escrita apenas no repositório alvo.
- `GITHUB_WEBHOOK_SECRET`: segredo HMAC-SHA256 configurado no webhook do GitHub.

### 4. Autenticação do `/mcp`
- **Bearer**: `Authorization: Bearer <MCP_AUTH_TOKEN>`, comparado em tempo constante. Se o cabeçalho `Authorization` existir, só ele é avaliado.
- **Cloudflare Access (opcional)**: Service Token (`Cf-Access-Client-Id` + `Cf-Access-Client-Secret`) ou usuário `ALLOWED_USER_EMAIL`. O Worker valida o JWT `Cf-Access-Jwt-Assertion` (RS256 via JWKS do time) e ignora esse cabeçalho quando o Access não está configurado.

---

## Webhook do GitHub

No repositório alvo, em **Settings → Webhooks → Add webhook**:
- **Payload URL**: `https://<seu-worker>.workers.dev/webhooks/github`
- **Content type**: `application/json`
- **Secret**: o mesmo valor de `GITHUB_WEBHOOK_SECRET`
- **Events**: `Let me select individual events` → `Pushes` e `Workflow runs`

Cada `push` na branch padrão valida `X-Hub-Signature-256` e enfileira na `INDEX_QUEUE` apenas os arquivos adicionados, modificados ou removidos. `Workflow runs` informa o resultado do deploy: sem ele, uma falha não cria a tarefa de correção.

---

## Ferramentas & Prompts do `/mcp`

- **Linguagem padrão**: `command` + Prompts (`resumo-projeto`, `redistribuir-ia`, `handoff-subagente`, `buscar-contexto`)
- **Fluxo multiagente**: `create_project`, `project_status`, `claim_task`, `heartbeat_task`, `handoff_task`, `complete_task`, `update_task`
- **Coordenação & contexto**: `acquire_file_lock`, `release_file_lock`, `report_quota_exhausted`, `set_agent_quota`, `rebalance_tasks`, `get_context_pack`
- **Memória compartilhada**: `save_memory`, `query_memory`
- **Roteamento de agentes**: `list_agent_profiles` mostra o catálogo. Cadastre novos clientes com `configure_agent_profile` e deixe o roteamento desligado até concluir um teste de execução. Use `recommend_agents` para escolher um candidato por capacidade e peso sem movimentar tarefas.
- **GitHub & Vectorize**: `semantic_search`, `get_tree`, `get_file`, `search_code`, `recent_commits`, `list_pull_requests`, `get_pr_diff`, `trigger_reindex` (`target=next` + backfill de memórias), `index_status`, `vector_eval`
  - Para descoberta de arquivos com pouco contexto, use `semantic_search(scope='repo-code', distinct_paths=true, include_snippets=false)`. Leia os intervalos relevantes com `get_file`; para um símbolo ou termo exato, use `search_code`.
- **Escrita protegida (bloqueada na branch padrão)**: `create_branch`, `commit_files` (nunca em `.github/`), `open_pull_request`, `comment_pr` (nunca com veredito `devflow-review:`)

### Comandos em linguagem padrão (tool `command`)
- `"o que falta fazer?"` → resumo e próximas tarefas
- `"codex sem token, passa tudo para o claude"` → preview; aplique com `confirm=true`
- `"busca onde valida webhook"` → busca semântica no Vectorize (`repo-code`)
- `"salva ADR: usar D1 para estado relacional"` → grava e vetoriza em `agent-memory`
- `"quais ADRs sobre autenticação?"` → consulta semântica nas memórias
- `"reindexar repositório"` / `"reindexar completo"` → enfileira a sincronização com o GitHub
- `"contexto para claude tarefa 3"` → monta um Context Pack dentro do orçamento de tokens

---

## Desenvolvimento, testes e deploy

```bash
npm run typecheck          # tsc --noEmit
npm test                   # vitest run
npm run dev                # npx wrangler dev (AI remoto; requer login na Cloudflare)
npx wrangler dev --local   # dev offline (D1/DO/Queue locais, sem AI/Vectorize)
npm run deploy             # npx wrangler deploy
```

### Fluxo de revisão e deploy automático
Toda mudança entra por branch + PR com base `main` e passa por três camadas (detalhes em `docs/SPEC.md`, "Fluxo de revisão e entrega"). Não abra PR empilhado (com base em outra branch de trabalho): o commit fica associado só a esse PR, e o release gate bloqueia todos os deploys seguintes (ver `docs/DECISIONS.md`, 2026-12-10).
1. **CI** (`.github/workflows/ci.yml`): typecheck + testes no PR.
2. **Revisão por IA**: o revisor comenta no PR com a 1ª linha `devflow-review: APPROVED <head-sha>` ou `devflow-review: CHANGES_REQUESTED <head-sha>` + motivo, onde `<head-sha>` é o SHA completo do último commit do PR (`gh pr view <n> --json headRefOid -q .headRefOid`); a tool MCP `review_task` faz isso. Vale o veredito mais recente de OWNER/MEMBER/COLLABORATOR para o head atual: a aprovação é opcional para o deploy automático. Um CHANGES_REQUESTED confiável e vigente ainda bloqueia a publicação.
3. **Merge com CI verde pelo operador ou agente autorizado.**

No push em `main`, `.github/workflows/deploy.yml` roda CI no SHA publicado e confirma que os commits desde `deployed/production` vieram de PRs incorporados em `main`. Com as duas verificações verdes, aplica as migrações D1 e publica o Worker. Um push direto sem PR continua bloqueado.

Se uma falha histórica impedir o gate de reconhecer a proveniência do código, não mova a tag nem rode `wrangler deploy` manualmente. Depois de verificar a árvore final de `main`, o operador pode comentar na issue aberta pelo gate:

```text
devflow-recovery: APPROVED <sha-completo-do-main>
<motivo da recuperação>
```

Então o mesmo `OWNER` deve executar o workflow manual **Recover blocked production deploy** (ref `main`), informando o número da issue e o mesmo SHA completo. O workflow exige que a issue corresponda ao head bloqueado, que esse head pertença a um PR mergeado com aprovação de IA, que o comentário seja de `OWNER` e corresponda ao head atual, que quem dispara seja o autor desse comentário e que CI passe; só então aplica migrações, publica e atualiza `deployed/production`. Exemplo:

```sh
ISSUE_NUMBER=24 # substitua pelo numero da issue de deploy bloqueado
MAIN_SHA=$(gh api repos/Lucasltx1/mandeta-devflow-mcp/commits/main --jq .sha)
gh workflow run recover-deploy.yml --ref main -f issue_number="$ISSUE_NUMBER" -f expected_sha="$MAIN_SHA"
```

O run do workflow e o comentário de aprovação ficam como trilha auditável. A recuperação não altera o gate automático normal.

Não faça merge em `main` durante a recuperação: o head é revalidado antes das migrações, mas o workflow não impede novos pushes. Se falhar, inicie um novo dispatch; reexecuções de jobs são bloqueadas. Antes do primeiro recovery, o Worker em produção ainda não contém o bloqueio do marcador `devflow-recovery` em `comment_pr`: o operador deve conferir pessoalmente a aprovação e não compartilhar sua credencial GitHub com o Worker.

Secrets do repositório (Settings → Secrets and variables → Actions, ou `gh secret set <NOME>` no PowerShell):
- `CLOUDFLARE_ACCOUNT_ID`: ID da conta (painel da Cloudflare, barra lateral de Workers & Pages).
- `CLOUDFLARE_API_TOKEN`: token criado em My Profile → API Tokens a partir do modelo **Edit Cloudflare Workers**, acrescentando **D1: Edit** e **Queues: Edit**, restrito à sua conta. Se o deploy falhar com erro de autorização, o log do wrangler indica a permissão que falta.

Rodar o gate localmente (ex.: conferir um intervalo): `GITHUB_TOKEN=$(gh auth token) GITHUB_REPOSITORY=<owner>/<repo> GATE_BRANCH=main GATE_REQUIRE_REVIEW=false BEFORE_SHA=<último deploy> GITHUB_SHA=<sha> node scripts/release-gate.mjs`. No CI, `BEFORE_SHA` é a tag `deployed/production` (movida a cada deploy).

### Autodiagnóstico do MCP
O workflow **MCP health** (`.github/workflows/mcp-health.yml`) roda todo dia às 09:17 UTC, sem LLM. Ele mantém uma única issue aberta enquanto algum limite de `scripts/mcp-health.mjs` estiver ultrapassado e a fecha quando a situação normaliza:
- família com menos de 50% de aprovação na 1ª rodada, a partir de 5 revisões;
- workflow com mais de 30% de falhas em 7 dias, a partir de 3 execuções e 2 falhas, sem contar as de PR;
- PR aberto há mais de 3 dias sem atividade;
- rascunho de aprendizado há mais de 3 dias sem veredito;
- indexação com erro, até um `trigger_reindex` concluir depois dela: o próximo merge só indexa os arquivos dele e não repara a falha;
- última varredura de skills com falha ou interrompida.

Os dois últimos vêm da ferramenta `pipeline_failures`, que devolve só o tipo do erro, porque a issue é pública.

Uma vez por dia, às 03:00 UTC, o Hermes também procura uma skill que falta ao MCP (`src/superai/skill-needs.ts`). Às 15:00 UTC ele tenta de novo, só se a primeira varredura falhou ou não rodou. Esses dois horários ficam sem o ciclo normal. Ele lê os últimos 30 dias de pareceres `CHANGES_REQUESTED` nos PRs e workflows com falha, ou seja, só o que já é público no GitHub: memórias e relatórios do D1 ficam de fora. Se pelo menos 3 fontes diferentes mostram a mesma causa e nenhuma skill a cobre, ele escreve um rascunho. O caminho até ACTIVE não muda: revisão do `argus`, PR, `review_skill` de outra família e merge. Cada varredura fica em `skill_scans` com o resultado e o motivo (`held`, `no_need`, `refused`, `unchanged`, `too_little_evidence` ou `failed`) e aparece no painel `/superai`. Com o repositório privado, nada é lido.

O ciclo do Hermes lê essa issue (`src/superai/health.ts`) e aprende com os achados que têm causa registrada: o feedback de revisão nos PRs da família ou o passo que falhou no workflow. Achado sem causa fica só na issue. Cada rascunho passa pela revisão do `argus` antes de virar memória, e o mesmo achado só volta ao Hermes com uma causa nova. Com o repositório privado, nada é enviado, porque os modelos são externos.

Para ver o diagnóstico sem mexer na issue: `gh workflow run mcp-health.yml --ref main -f dry_run=true`. Se o MCP ou a API do GitHub não responder, o job falha.

### Provisionar o bucket R2 de artefatos V3

Antes de incorporar o PR que adiciona `V3_ARTIFACTS`, o operador deve habilitar R2 na conta usada pelo deploy e criar o bucket privado com o nome fixado em `wrangler.jsonc`. Se o bucket já existir, confirme o nome e a conta com o comando de listagem.

```bash
npx wrangler r2 bucket create mandeta-devflow-v3-artifacts
npx wrangler r2 bucket list
```

Use uma credencial da conta com **Workers R2 Storage: Edit** para o provisionamento. Configure também essa permissão no token do Actions da mesma conta para o deploy do binding. Confirme a existência do bucket antes do merge, pois o deploy automático passa a usar o binding nomeado.

Crie o bucket vazio e dedique-o ao serviço de artefatos. A migração D1 `0022_v3_artifact_quota.sql` contabiliza os bytes armazenados e as reservas de gravação para todos os projetos e runs, com teto de **9.000.000.000 bytes**. Cada artefato continua limitado a 10 MiB. Escritas e exclusões diretas pelo painel, Wrangler ou API ficam fora da contabilidade do serviço. Cada gravação usa uma chave R2 própria, nunca reutilizada, e o D1 (migração `0023_v3_artifact_versions.sql`) indica qual versão está ativa; assim, uma gravação atrasada ou repetida só atinge a própria versão. Essa migração exige `v3_artifact_usage` vazia e falha se houver linhas da `0022`. Substituir um artefato exige espaço livre para a versão nova inteira, porque a antiga só é removida depois. Para liberar espaço, use `delete` (um artefato) ou `deleteRun` (um run): os artefatos deixam de ser servidos na hora, e a chamada libera até 100 versões. Se ela devolver `more: true` ou falhar com `release_unconfirmed`, continue com `release`, que só libera o que já foi excluído ou substituído; repetir a exclusão apagaria também o que foi gravado depois. Uma gravação com resultado incerto também continua cobrada: depois de uma hora (`RECONCILE_GRACE_MS`), `reconcile` ativa a que chegou ao R2 e descarta a que não chegou. Toda versão removida ou descartada deixa na sua chave um marcador vazio e permanente, que barra uma gravação atrasada ou repetida. Não apague esses marcadores nem crie regras de ciclo de vida que expirem objetos neste bucket.

Uma pré-condição de escrita rejeitada libera a reserva, a menos que o objeto na chave seja da própria gravação, repetida; nesse caso ela é confirmada. O campo `v3WriteId` nos metadados do objeto identifica a reserva que o gravou. Não altere reservas pendentes diretamente no D1: use `reconcile`.

O operador faz tudo isso pela ferramenta MCP `manage_artifacts` (`delete_artifact` e `delete_run` exigem `confirm=true`). De hora em hora, um cron próprio continua `release` e `reconcile` sozinho, em lotes. Nenhum artefato ativo é excluído por idade, a menos que `V3_ARTIFACT_RETENTION_DAYS` esteja definido; veja a [ADR-007](docs/adr/ADR-007-artifact-retention.md).

### Ativar os runs V3

O código nasce desligado ([ADR-006](docs/adr/ADR-006-first-v3-run.md)). O Worker cria e executa cada run; o orchestrator decide quando avançar ([detalhes](orchestrator/README.md#runs-v3)). Para ativar:

1. O `ORCHESTRATOR_URL` já está em `wrangler.jsonc`. No Worker, grave dois segredos diferentes entre si e de todos os outros tokens, com 32 caracteres ou mais: `npx wrangler secret put ORCHESTRATOR_AUTH_TOKEN` (o mesmo valor do Render; também liga a verificação diária do orchestrator) e `npx wrangler secret put V3_ORCHESTRATOR_TOKEN` (grave o mesmo valor no Render).
2. `"V3_RUNS_ENABLED": "true"` já está em `vars` do `wrangler.jsonc`; mude por PR.
3. Com a ferramenta de operador `register_v3_agent`, registre no projeto um agente com a capacidade `text-generation`, provedor `workers-ai` e modelo `granite-4.0-h-micro` ou `gemma-4-26b-a4b-it`; ela cria o runtime e o worker que você nomear. O `agentId` e o projeto precisam ser os de `V3_ROUTING_CONFIG`, no `wrangler.jsonc` ([guia](docs/V3_ROUTING_CONFIG.md)): hoje, `writer` (Granite) em `mandeta-devflow-v3-operation` e, em `mandeta-devflow-v3-quality`, também `writer-gemma` (Gemma).

Use `start_run`, `run_status` e `cancel_run`. O motivo de uma falha fica em `v3_runs.failure_code` e no log `v3.run.finished`. Para impedir novos runs, desligue `V3_RUNS_ENABLED` ou ative o kill switch do projeto; os que já começaram terminam. Para parar tudo, apague o segredo `V3_ORCHESTRATOR_TOKEN`: o Render deixa de iniciar etapas, mas uma etapa já iniciada termina, uma chamada já autenticada ainda pode iniciar outra, e um run que ainda estiver ativo pode voltar a executar quando o segredo for restaurado. Siga a parada total em [`docs/V3_OPERATIONS.md`](docs/V3_OPERATIONS.md#parada-total).

### Blue/green do Vectorize
Mudanças que afetam o banco vetorial (modelo de embedding, dimensões, metadados) nunca alteram o índice ativo no lugar. O índice ativo (`VECTORIZE`) continua servindo todas as buscas enquanto um índice candidato (`VECTORIZE_NEXT`) é preenchido e avaliado.

1. **Criar o candidato**: Actions → **Vectorize provision** → Run workflow, com `index_name` (`mandeta-devflow-index-vN`) e o modelo. O workflow cria o índice e os metadata indexes (`scope`, `category`, `project_id`). O token precisa também de **Vectorize: Edit**.
2. **PR de ligação** (passa pelas 3 camadas): em `wrangler.jsonc`, adicione `{ "binding": "VECTORIZE_NEXT", "index_name": "mandeta-devflow-index-vN" }` e, se o modelo mudar, `"EMBEDDING_MODEL_NEXT": "<modelo>"` em `vars`. Depois do deploy, toda escrita (webhook, `trigger_reindex`, `save_memory`) vai para os dois índices; falha no candidato nunca derruba o ativo: gera log `index.candidate_write_failed` e devolve o job à fila, e se persistir até a última tentativa o run termina `done` com `error_message` "candidate stale ...".
3. **Preencher**: `trigger_reindex(mode="full", target="next")`. O modo `full` reprocessa todo arquivo, mesmo que o controle do candidato (`indexed_files_next`) já o liste, então restos de um candidato anterior não atrapalham. A resposta traz `memories.nextCursor`; enquanto não for `null`, repita com `memory_after_id=<nextCursor>` (as memórias de agentes moram no mesmo índice e precisam ir junto). Acompanhe com `index_status` (campo `candidate`) até `filesIndexed` do candidato igual ao ativo e sem `candidate stale` no `error_message` dos runs desde o início do preenchimento (linhas `pending` de escritas em andamento ou que falharam não entram na contagem); se `candidate` vier como `{ error }`, a configuração do candidato (ex.: `EMBEDDING_MODEL_NEXT`) está inválida e ele está desligado, sem afetar o ativo. O status não conta memórias: antes de promover, rode o backfill de memórias até `nextCursor` = `null` (é idempotente). Para reparar lacunas: `trigger_reindex(mode="incremental", target="next")`.
4. **Avaliar**: `vector_eval` (padrão: `tests/fixtures/golden-queries.json` da branch padrão; ou `queries=[{query, expected_paths}]`). Compare `recallAtK` e `mrr` de `active` e `candidate`; `delta` positivo = candidato melhor. Cole o relatório no PR de promoção.
5. **PR de promoção** (passa pelas 3 camadas): em `wrangler.jsonc`, troque o `index_name` de `VECTORIZE` para o candidato, defina `"EMBEDDING_MODEL"` com o modelo do candidato (se mudou) e remova `VECTORIZE_NEXT`/`EMBEDDING_MODEL_NEXT`. Inclua uma migração `migrations/000N_promote_index_vN.sql`:
   ```sql
   DELETE FROM indexed_files;
   INSERT INTO indexed_files SELECT * FROM indexed_files_next;
   DELETE FROM indexed_files_next;
   ```
   O deploy aplica a migração antes de publicar o Worker; nesse intervalo o Worker antigo ainda grava no índice velho e no `indexed_files`. Por isso, **obrigatório** logo após o deploy: `trigger_reindex(mode="full")` (reprocessa tudo no novo ativo, ignorando o controle).
6. **Rollback**: PR revertendo a promoção (volta o `index_name` antigo e o modelo). O índice antigo não recebeu escritas depois da promoção, então em seguida rode `trigger_reindex(mode="full")` (obrigatório: o `indexed_files` descreve o índice promovido, e o `full` reprocessa tudo ignorando esse controle) e o backfill de memórias no ativo (`trigger_reindex(mode="full", memories=true)`, repetindo com `memory_after_id`). Só apague o índice antigo (`npx wrangler vectorize delete <nome>`) quando não precisar mais de rollback.

Custos e limites: com candidato ligado, cada arquivo é embedado duas vezes (mesmo com o mesmo modelo), dobrando o uso de Workers AI durante o blue/green; mantenha o candidato ligado só pelo tempo da validação. O plano gratuito permite 50 subrequests por invocação: cada mensagem da fila planeja no máximo 35 chamadas ao GitHub (`GITHUB_CALLS_PER_MESSAGE`; um arquivo custa uma por nível do caminho, mais o download) e cada invocação processa uma só mensagem (`max_batch_size: 1`).
