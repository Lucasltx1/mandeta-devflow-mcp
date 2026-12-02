# mandeta-devflow-mcp — Especificação Técnica

## Objetivo
Construir um servidor MCP remoto hospedado na Cloudflare (`mandeta-devflow-mcp`) que evolui o fluxo do `devflow` para orquestração multiagente na nuvem, conectado a 1 repositório GitHub (leitura e escrita protegida), com indexação semântica no Cloudflare Vectorize, memória compartilhada (ADRs/decisões), locks/handoffs atômicos entre subagentes e redistribuição dinâmica de contexto e tarefas conforme capacidade e cota de cada IA.

## Usuários
- **Operador único (dono do sistema)**: administra o repositório conectado, acompanha o quadro de tarefas, gerencia cotas das IAs (ex.: quando o Codex fica sem tokens), audita memórias/ADRs e testa buscas semânticas no painel web.
- **Agentes e Subagentes de IA** (Claude com subagentes, Antigravity, Codex): consomem o endpoint `/mcp` para obter Context Packs otimizados, reivindicar tarefas com lease, travar arquivos em edição, trocar handoffs, salvar decisões arquiteturais e abrir branches/PRs no GitHub.

## Requisitos funcionais
1. **Orquestração Multiagente & Handoff**:
   - Criação e acompanhamento de projetos e tarefas com dependências (`create_project`, `project_status`, `update_task`).
   - Reivindicação atômica de tarefa (`claim_task`) com `lease_ttl_sec`, renovação (`heartbeat_task`), transferência estruturada (`handoff_task`) e conclusão (`complete_task`).
   - Locks lógicos de arquivos/caminhos (`acquire_file_lock`, `release_file_lock`) via Durable Object para evitar colisão entre subagentes paralelos.
2. **Redistribuição por Capacidade e Cota**:
   - Perfis declarativos de agentes (`claude`, `antigravity`, `codex` e especializações de subagentes) com capacidades e status de cota (`available`, `throttled`, `exhausted`).
   - Ferramenta `set_agent_quota` e `rebalance_tasks` para reatribuir tarefas pendentes/bloqueadas para agentes disponíveis compatíveis.
   - Ferramenta `get_context_pack` que monta um pacote compacto sob medida para o agente solicitante (seções da spec + ADRs relevantes + trechos semânticos + locks ativos) respeitando `max_tokens`.
3. **Memória Compartilhada & ADRs**:
   - `save_memory` grava decisões arquiteturais (`adr`), armadilhas (`pitfall`), convenções (`convention`) e notas de handoff (`handoff`) no D1 e vetoriza no Vectorize (`agent-memory`).
   - `query_memory` realiza busca semântica + filtro por tipo/tags/projeto.
4. **Contexto Semântico & Leitura Exata do GitHub**:
   - Indexação automática (inicial + incremental via webhook `push` + fila `INDEX_QUEUE`) no Cloudflare Vectorize (`repo-code`) usando embeddings Workers AI (`@cf/baai/bge-m3`).
   - `semantic_search` retorna trechos com `path`, `start_line`, `end_line`, `blob_sha` e `score`.
   - Leitura exata: `get_tree`, `get_file` (com intervalo de linhas), `search_code`, `recent_commits`, `list_pull_requests`, `get_pr_diff`, `trigger_reindex`, `index_status`.
5. **Escrita Segura no GitHub**:
   - `create_branch`, `commit_files` (batch via Git Data API), `open_pull_request`, `comment_pr`.
   - Guardrail obrigatório: recusar escrita direta na branch padrão (`GITHUB_DEFAULT_BRANCH`).
6. **Comandos em Linguagem Padrão (Natural Language Command Layer)**:
   - Ferramenta MCP `command` (além de MCP Prompts pré-configurados) que aceita instruções em português/inglês simples (ex.: *"codex sem token, passa tudo para o claude"*, *"busca onde valida webhook"*, *"salva ADR: usar D1"*, *"o que falta fazer?"*) e roteia para a ação estruturada correspondente.
   - Endpoint `POST /api/command` consumido pela Barra de Comando do painel web, usando matcher determinístico rápido + fallback estruturado via Workers AI (`@cf/meta/llama-3.1-8b-instruct`). Ações de leitura executam imediatamente; ações mutáveis sensíveis (escrita no GitHub ou rebalance em lote) retornam preview para confirmação em 1 clique (`confirm=true`).

## Requisitos não funcionais
- **Segurança & Login Único por E-mail**:
  - **Painel Web (`/`, `/api/*`)**: suporta autenticação zero-fricção via **Cloudflare Access** (`Cf-Access-Jwt-Assertion` validado via JWKS do `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD` e travado estritamente em `email === env.ALLOWED_USER_EMAIL`, sem auto-cadastro de outros usuários). Como fallback em ambientes sem Access na frente, oferece login único travado no mesmo `ALLOWED_USER_EMAIL` + segredo mestre que emite cookie `HttpOnly; Secure; SameSite=Lax` assinado por HMAC-SHA256 válido por 30 dias (sem pedir login toda vez).
  - **Endpoint `/mcp`**: autenticação via `Authorization: Bearer <MCP_AUTH_TOKEN>` (comparação constant-time, configurado 1 única vez no cliente MCP do Claude) ou Cloudflare Access Service Token.
  - **Webhook `/webhooks/github`**: validado via HMAC-SHA256 (`X-Hub-Signature-256`).
- **Prevenção de vazamento**: Lista de exclusão rígida na indexação (`.env*`, `*.pem`, `*.key`, `secrets/`, `node_modules/`, `dist/`, `.git/`, binários) + limite de tamanho por arquivo.
- **Confiabilidade & Concorrência**: `claim_task` e locks executados em Durable Object (`AgentCoordinatorDO`) com SQLite/estado transacional para evitar corrida entre subagentes.
- **Observabilidade**: `observability.enabled = true` e `observability.traces.enabled = true` em `wrangler.jsonc`, com logs JSON estruturados sem vazar segredos.
- **Compatibilidade Cloudflare**: `compatibility_date` atual, `nodejs_compat` habilitado e tipos sincronizados via `wrangler types`.

## Arquitetura
- **Cloudflare Worker Principal (`src/index.ts`)**: Roteador HTTP que atende `/mcp` (Streamable HTTP MCP Server), `/webhooks/github`, `/api/*` (API REST do painel) e serve os assets estáticos (`ASSETS`) em `/`.
- **Durable Object (`AgentCoordinatorDO`)**: Serializa `claim_task`, `heartbeat_task`, expiração automática de leases e `acquire_file_lock` / `release_file_lock`.
- **Cloudflare D1 (`DB`)**: Persistência relacional de projetos, tarefas, histórico de handoffs, perfis/cotas de agentes, memórias/ADRs, registro de arquivos indexados (`blob_sha`) e execuções de sincronização.
- **Cloudflare Vectorize (`VECTORIZE`) + Workers AI (`AI`)**: Índice vetorial de 1024 dimensões (`cosine`, modelo `@cf/baai/bge-m3`) segmentado por metadado `scope` (`repo-code` e `agent-memory`).
- **Cloudflare Queues (`INDEX_QUEUE`)**: Processa lotes de arquivos modificados/removidos para chunking com preservação de linha, cálculo de embedding e upsert/delete no Vectorize sem estourar limites de CPU do Worker.
- **Cliente GitHub (`src/github/`)**: Wrapper sobre GitHub REST & Git Data API com controle de rate-limit e bloqueio explícito de commit na branch padrão.

## Modelo de dados
Tabelas no **Cloudflare D1** (`migrations/0001_init.sql`):
- `projects`: `id`, `slug` (unique), `name`, `summary`, `spec_md`, `repo_owner`, `repo_name`, `default_branch`, `created_at`.
- `tasks`: `id`, `project_id`, `seq_num`, `title`, `description`, `kind` (`build|ui|test`), `status` (`PENDING|IN_PROGRESS|REVIEW|COMPLETE|BLOCKED`), `assignee`, `claimed_by`, `lease_expires_at`, `files_json`, `acceptance_json`, `spec_sections_json`, `verify_cmd`, `depends_on_json`, `branch_name`, `pr_url`, `report`, `created_at`, `updated_at`.
- `task_handoffs`: `id`, `task_id`, `from_agent`, `to_agent`, `summary`, `files_touched_json`, `next_steps`, `created_at`.
- `agent_profiles`: `agent_id` (PK: `claude`, `antigravity`, `codex`, ou subagente), `display_name`, `capabilities_json`, `quota_status` (`available|throttled|exhausted`), `max_context_tokens`, `priority_order`, `updated_at`.
- `memories`: `id`, `project_id`, `category` (`adr|pitfall|convention|handoff`), `title`, `content`, `tags_json`, `author_agent`, `vector_id`, `created_at`.
- `indexed_files`: `path` (PK), `blob_sha`, `chunk_count`, `size_bytes`, `last_indexed_at`.
- `sync_runs`: `id`, `trigger` (`manual|webhook`), `commit_sha`, `status` (`queued|running|done|error`), `files_total`, `files_processed`, `error_message`, `started_at`, `finished_at`.

Estado transacional no **Durable Object (`AgentCoordinatorDO`)**:
- `file_locks` (SQLite interno do DO): `path` (PK), `holder_agent`, `task_id`, `expires_at`.

## Endpoints
### Endpoint MCP
- `ALL /mcp` (autenticado via `Authorization: Bearer <MCP_AUTH_TOKEN>`): expõe as ferramentas MCP e Prompts:
  - Linguagem Padrão: `command` (roteador em linguagem natural) + MCP Prompts (`resumo-projeto`, `redistribuir-ia`, `handoff-subagente`, `buscar-contexto`)
  - Fluxo: `create_project`, `project_status`, `claim_task`, `heartbeat_task`, `handoff_task`, `complete_task`, `update_task`
  - Coordenação & Contexto: `acquire_file_lock`, `release_file_lock`, `set_agent_quota`, `rebalance_tasks`, `get_context_pack`
  - Memória: `save_memory`, `query_memory`
  - GitHub & Vectorize: `semantic_search`, `get_tree`, `get_file`, `search_code`, `recent_commits`, `list_pull_requests`, `get_pr_diff`, `trigger_reindex`, `index_status`
  - Escrita GitHub: `create_branch`, `commit_files`, `open_pull_request`, `comment_pr`

### Webhooks, Auth & API do Painel
- `POST /webhooks/github`: valida `X-Hub-Signature-256`, extrai arquivos adicionados/modificados/removidos do evento `push` e publica jobs na `INDEX_QUEUE`.
- `GET /api/auth/me` e `POST /api/auth/login` / `POST /api/auth/logout`: retorna sessão ativa (via Cloudflare Access JWT ou cookie `HttpOnly` persistente de 30 dias); `login` aceita exclusivamente `ALLOWED_USER_EMAIL` + segredo (sem cadastro de outros usuários).
- `POST /api/command`: recebe `{ text, project_slug?, confirm? }`, interpreta linguagem padrão e executa ou retorna preview de confirmação.
- `GET /api/dashboard`: retorna projetos, tarefas, handoffs recentes, `agent_profiles`, locks ativos do DO, últimas memórias e último `sync_run` + contagem de chunks.
- `POST /api/agents/:agentId/quota`: atualiza `quota_status` (`available|throttled|exhausted`) e, se `rebalance=true`, executa redistribuição de tarefas pendentes.
- `POST /api/tasks/:taskId/rebalance`: reatribui manualmente ou automaticamente uma tarefa específica.
- `GET /api/memories` e `POST /api/memories`: lista/busca memórias no Vectorize/D1 e cria nova ADR/nota pela UI.
- `POST /api/index/reindex` e `POST /api/index/search`: dispara reindexação (`full` ou `incremental`) e executa busca semântica de teste para a UI.

## Interface
Painel web estático servido via Workers Assets (`public/index.html`, `public/styles.css`, `public/app.js`), com estética de **console operacional dark-mode** (tipografia monoespaçada para IDs/paths/SHAs, alto contraste, layout responsivo com sidebar de navegação e área principal).

### Telas / Visões e Fluxo
1. **Login Único Persistente (`auth-gate`)**:
   - Ao abrir o painel, chama `GET /api/auth/me`. Se autenticado via Cloudflare Access ou cookie `HttpOnly` persistente, entra direto sem nenhuma tela de login.
   - Caso não haja sessão (ex.: uso sem Cloudflare Access pela primeira vez), exibe tela única pedindo **e-mail permitido** + **chave de acesso** (sem botão de registrar/criar conta); ao autenticar, grava cookie `HttpOnly` de 30 dias para não pedir novamente.
2. **Barra Global de Comando em Linguagem Padrão (`Ctrl+K` / Topo)**:
   - Input sempre acessível no topo do painel com sugestões rápidas em português (ex.: *"Passar tarefas do Codex para o Claude"*, *"Reindexar repositório"*, *"Buscar onde fica a auth"*, *"Salvar ADR..."*).
   - Exibe resposta estruturada logo abaixo da barra ou card de confirmação em 1 clique quando a ação alterar dados críticos/GitHub.
3. **Visão 1 — Quadro de Fluxo & Handoffs**:
   - Barra superior com seletor de projeto, filtro por agente (`Todos`, `claude`, `antigravity`, `codex`) e botão de atualizar.
   - Colunas Kanban: `PENDING`, `IN_PROGRESS` (mostra `claimed_by` + contagem regressiva do lease), `REVIEW`, `COMPLETE` e aba/seção `BLOCKED`.
   - Clicar em qualquer card abre um **Drawer lateral** com descrição, critérios de aceitação, `files`, histórico de `task_handoffs`, link do PR (se houver) e ação rápida de **Reatribuir agente**.
3. **Visão 2 — Agentes, Cotas & Locks**:
   - Grid de cards por perfil de agente (`claude`, `antigravity`, `codex`), exibindo capacidades, prioridade, contagem de tarefas abertas e seletor imediato de cota (`Available`, `Throttled`, `Exhausted`).
   - Botão destaque **"Redistribuir tarefas pendentes"** que chama `/api/agents/:id/quota` ou rebalance global e mostra resumo de quantas tarefas foram movidas.
   - Tabela de **Locks de Arquivos Ativos** (caminho, agente detentor, tarefa, expiração do TTL).
4. **Visão 3 — Memória Compartilhada & ADRs**:
   - Barra de busca semântica + chips de filtro (`Todos`, `adr`, `pitfall`, `convention`, `handoff`).
   - Lista de cards expansíveis com autor, tags e data + botão **"+ Nova Memória / ADR"** abrindo modal de criação.
5. **Visão 4 — Repositório & Índice Vectorize**:
   - Card de saúde do repositório (`owner/repo`, último commit indexado, arquivos vetorizados, chunks totais, status do último `sync_run`) + botão **"Reindexar Repositório"**.
   - **Playground Semântico**: input de consulta + filtro de escopo (`repo-code` / `agent-memory`) exibindo score, arquivo, intervalo de linhas e trecho retornado para validar o contexto recebido pelas IAs.

### Estados obrigatórios
- **Loading**: skeletons nos cards e spinner discreto em botões de ação.
- **Empty**: mensagens orientativas quando ainda não há projeto criado, memórias salvas ou arquivos indexados (com CTA direto para indexar).
- **Error**: banner/toast com código HTTP e mensagem clara + botão tentar novamente.

## Fora de escopo
- OAuth 2.1 multi-tenant e gerenciamento de múltiplos usuários.
- Suporte dinâmico a múltiplos repositórios simultâneos (MVP opera com 1 repositório configurado por ambiente).
- Execução remota de build/testes dentro da Cloudflare (testes rodam no cliente local ou GitHub Actions).
- Parser AST nativo multi-linguagem (MVP usa chunking estruturado por headers Markdown, blocos de código e janela com overlap + leitura exata de linhas via API).

## Riscos
- **Colisão de subagentes paralelos**: mitigado por Durable Object serializando `claim_task` com lease TTL e `file_locks`.
- **Timeout na indexação inicial de repositório grande**: mitigado por Cloudflare Queue processando em lotes por `blob_sha`.
- **Vazamento de segredos no índice semântico**: mitigado por denylist rígida na ingestão e validação de tamanho.
- **Escrita destrutiva na `main`**: mitigado por bloqueio programático no cliente GitHub impedindo commits na branch padrão.
- **Pipeline sem Codex disponível**: plano inicial usa `skip_review=true` e concentra implementação/testes no Claude + UI/docs no Antigravity até eventual recarga do Codex.
