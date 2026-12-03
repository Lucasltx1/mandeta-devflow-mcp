# mandeta-devflow-mcp — Especificação Técnica

## Objetivo
Construir um servidor MCP remoto hospedado na Cloudflare (`mandeta-devflow-mcp`) que evolui o fluxo do `devflow` para orquestração multiagente na nuvem, conectado a 1 repositório GitHub (leitura e escrita protegida), com indexação semântica no Cloudflare Vectorize, memória compartilhada (ADRs/decisões), locks/handoffs atômicos entre subagentes e redistribuição dinâmica de contexto e tarefas conforme capacidade e cota de cada IA.

## Usuários
- **Operador único (dono do sistema)**: administra o repositório conectado, acompanha as tarefas, gerencia cotas das IAs (ex.: quando o Codex fica sem tokens), audita memórias/ADRs e testa buscas semânticas, tudo pelas ferramentas MCP a partir do próprio cliente de IA (não há painel web).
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
   - Leitura exata: `get_tree`, `get_file` (com intervalo de linhas), `search_code`, `recent_commits`, `list_pull_requests`, `get_pr_diff`, `trigger_reindex`, `index_status`, `vector_eval` (consultas-ouro: recall@k e MRR do índice ativo × candidato).
5. **Escrita Segura no GitHub**:
   - `create_branch`, `commit_files` (batch via Git Data API), `open_pull_request`, `comment_pr`.
   - Guardrail obrigatório: recusar escrita direta na branch padrão (`GITHUB_DEFAULT_BRANCH`).
6. **Comandos em Linguagem Padrão (Natural Language Command Layer)**:
   - Ferramenta MCP `command` (além de MCP Prompts pré-configurados) que aceita instruções em português/inglês simples (ex.: *"codex sem token, passa tudo para o claude"*, *"busca onde valida webhook"*, *"salva ADR: usar D1"*, *"o que falta fazer?"*) e roteia para a ação estruturada correspondente.
   - Usa matcher determinístico rápido + fallback estruturado via Workers AI (`@cf/meta/llama-3.1-8b-instruct`). Ações de leitura executam imediatamente; ações mutáveis sensíveis (escrita no GitHub ou rebalance em lote) retornam preview para confirmação em 1 clique (`confirm=true`).

## Requisitos não funcionais
- **Segurança & identidade única**:
  - **Endpoint `/mcp`**: autenticação via `Authorization: Bearer <MCP_AUTH_TOKEN>` (comparação constant-time) ou Cloudflare Access (`Cf-Access-Jwt-Assertion` validado via JWKS do `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD`), aceitando Service Token ou exclusivamente `email === env.ALLOWED_USER_EMAIL`, sem auto-cadastro.
  - **Webhook `/webhooks/github`**: validado via HMAC-SHA256 (`X-Hub-Signature-256`).
- **Prevenção de vazamento**: Lista de exclusão rígida na indexação (`.env*`, `*.pem`, `*.key`, `secrets/`, `node_modules/`, `dist/`, `.git/`, binários) + limite de tamanho por arquivo.
- **Confiabilidade & Concorrência**: `claim_task` e locks executados em Durable Object (`AgentCoordinatorDO`) com SQLite/estado transacional para evitar corrida entre subagentes.
- **Observabilidade**: `observability.enabled = true` e `observability.traces.enabled = true` em `wrangler.jsonc`, com logs JSON estruturados sem vazar segredos.
- **Compatibilidade Cloudflare**: `compatibility_date` atual, `nodejs_compat` habilitado e tipos sincronizados via `wrangler types`.

## Arquitetura
- **Cloudflare Worker Principal (`src/index.ts`)**: Roteador HTTP que atende `/mcp` (Streamable HTTP MCP Server) e `/webhooks/github`; qualquer outro caminho responde `404`.
- **Durable Object (`AgentCoordinatorDO`)**: Serializa `claim_task`, `heartbeat_task`, expiração automática de leases e `acquire_file_lock` / `release_file_lock`.
- **Cloudflare D1 (`DB`)**: Persistência relacional de projetos, tarefas, histórico de handoffs, perfis/cotas de agentes, memórias/ADRs, registro de arquivos indexados (`blob_sha`) e execuções de sincronização.
- **Cloudflare Vectorize (`VECTORIZE`) + Workers AI (`AI`)**: Índice vetorial de 1024 dimensões (`cosine`, modelo `@cf/baai/bge-m3`) segmentado por metadado `scope` (`repo-code` e `agent-memory`). Modelo configurável por `EMBEDDING_MODEL` (lista fechada em `src/indexing/targets.ts`). Durante uma mudança blue/green, um índice candidato opcional (`VECTORIZE_NEXT`, modelo `EMBEDDING_MODEL_NEXT`) recebe as mesmas escritas, com falhas isoladas do ativo.
- **Cloudflare Queues (`INDEX_QUEUE`)**: Processa lotes de arquivos modificados/removidos para chunking com preservação de linha, cálculo de embedding e upsert/delete no Vectorize sem estourar limites de CPU do Worker.
- **Cliente GitHub (`src/github/`)**: Wrapper sobre GitHub REST & Git Data API com controle de rate-limit e bloqueio explícito de commit na branch padrão.

## Modelo de dados
Tabelas no **Cloudflare D1** (`migrations/0001_init.sql`):
- `projects`: `id`, `slug` (unique), `name`, `summary`, `spec_md`, `repo_owner`, `repo_name`, `default_branch`, `created_at`.
- `tasks`: `id`, `project_id`, `seq_num`, `title`, `description`, `kind` (`build|ui|test`), `status` (`PENDING|IN_PROGRESS|REVIEW|COMPLETE|BLOCKED`), `assignee`, `claimed_by`, `lease_expires_at`, `files_json`, `acceptance_json`, `spec_sections_json`, `verify_cmd`, `depends_on_json`, `branch_name`, `pr_url`, `report`, `implemented_by`, `reviewer`, `review_feedback`, `review_rounds` (`migrations/0002_review.sql`), `created_at`, `updated_at`.
- `task_handoffs`: `id`, `task_id`, `from_agent`, `to_agent`, `summary`, `files_touched_json`, `next_steps`, `created_at`.
- `agent_profiles`: `agent_id` (PK: `claude`, `antigravity`, `codex`, ou subagente), `display_name`, `capabilities_json`, `quota_status` (`available|throttled|exhausted`), `max_context_tokens`, `priority_order`, `updated_at`.
- `memories`: `id`, `project_id`, `category` (`adr|pitfall|convention|handoff`), `title`, `content`, `tags_json`, `author_agent`, `vector_id`, `created_at`.
- `indexed_files`: `path` (PK), `blob_sha`, `chunk_count`, `size_bytes`, `last_indexed_at`.
- `indexed_files_next` (`migrations/0003_indexed_files_next.sql`): mesma forma, controle do índice candidato (`VECTORIZE_NEXT`); copiado para `indexed_files` no PR de promoção.
- `sync_runs`: `id`, `trigger` (`manual|webhook`), `commit_sha`, `status` (`queued|running|done|error`), `files_total`, `files_processed`, `error_message`, `started_at`, `finished_at`.

Estado transacional no **Durable Object (`AgentCoordinatorDO`)**:
- `file_locks` (SQLite interno do DO): `path` (PK), `holder_agent`, `task_id`, `expires_at`.

## Endpoints
### Endpoint MCP
- `ALL /mcp` (autenticado via `Authorization: Bearer <MCP_AUTH_TOKEN>`): expõe as ferramentas MCP e Prompts:
  - Linguagem Padrão: `command` (roteador em linguagem natural) + MCP Prompts (`resumo-projeto`, `redistribuir-ia`, `handoff-subagente`, `buscar-contexto`)
  - Fluxo: `create_project`, `project_status`, `claim_task`, `heartbeat_task`, `handoff_task`, `complete_task`, `update_task`, `review_task`
  - Coordenação & Contexto: `acquire_file_lock`, `release_file_lock`, `set_agent_quota`, `rebalance_tasks`, `get_context_pack`
  - Memória: `save_memory`, `query_memory`
  - GitHub & Vectorize: `semantic_search`, `get_tree`, `get_file`, `search_code`, `recent_commits`, `list_pull_requests`, `get_pr_diff`, `trigger_reindex` (`target`: `active`|`next`, backfill de memórias com `memory_after_id`), `index_status`, `vector_eval`
  - Escrita GitHub: `create_branch`, `commit_files`, `open_pull_request`, `comment_pr`

### Webhook
- `POST /webhooks/github`: valida `X-Hub-Signature-256`, extrai arquivos adicionados/modificados/removidos do evento `push` e publica jobs na `INDEX_QUEUE`.

## Fluxo de revisão e entrega
- **Camada 1 — CI** (`.github/workflows/ci.yml`): `npm run typecheck` e `npm test` em todo PR.
- **Camada 2 — Revisão por IA**: o revisor (agente diferente do implementador) registra o veredito com `comment_pr`, primeira linha `devflow-review: APPROVED <head-sha>` ou `devflow-review: CHANGES_REQUESTED [<head-sha>]`, seguida do motivo. `<head-sha>` é o SHA completo (40 hex) do último commit do PR revisado. Vale o veredito mais recente (por `updated_at` do comentário) de autor OWNER/MEMBER/COLLABORATOR que cite o head atual ou nenhum SHA; aprovação sem SHA ou de outro SHA não conta, então todo commit novo exige nova revisão. No servidor, `complete_task` de tarefa com PR vai para `REVIEW`, e `review_task` (tarefa 14) fecha ou devolve a tarefa.
- **Limites da camada 2 no servidor**: o `agent` é autodeclarado por quem tem o `MCP_AUTH_TOKEN`, então "revisor ≠ implementador" (mesma família `claude`/`claude:x` também é recusada) é convenção entre agentes, não fronteira de segurança. `review_task` só revisa PR aberto. Se o veredito for gravado mas o comentário no PR falhar, a tarefa já não está em `REVIEW` e o deploy segue bloqueado: publique o comentário com `comment_pr` no mesmo formato (`devflow-review: <VEREDITO> <head-sha> by <agente>`).
- **Camada 3 — Operador**: só o operador faz merge em `main`.
- **Deploy** (`.github/workflows/deploy.yml`): no push em `main`, roda CI + release gate (`scripts/release-gate.mjs`). O gate examina todos os commits desde a tag `deployed/production` (último deploy; sem a tag, usa o commit anterior ao push): cada um precisa pertencer a PR mergeado em `main`, e cada PR precisa estar aprovado. Se ambos passam, aplica migrações D1 remotas, `wrangler deploy` e move a tag. Release gate reprovado → nada é publicado e uma issue é aberta. Secrets do repositório: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.
- **Mudanças no Vectorize (blue/green, tarefa 15)**: índice candidato versionado (`mandeta-devflow-index-vN`) ligado como `VECTORIZE_NEXT`; a fila grava nos dois enquanto o candidato existir; `trigger_reindex` pode preencher só o candidato; avaliação com consultas-ouro compara ativo × candidato; a promoção é um PR que troca o `index_name` de `VECTORIZE` e passa pelas três camadas. O índice anterior é mantido até o operador apagá-lo.

## Interface
Não há painel web nem API REST (`/api/*`). Toda a interação do operador e das IAs acontece pelas ferramentas e prompts MCP do endpoint `/mcp` (ver `docs/DECISIONS.md`, 2026-12-02).

## Fora de escopo
- Painel web, API REST `/api/*` e login por navegador (removidos em 2026-12-02).
- OAuth 2.1 multi-tenant e gerenciamento de múltiplos usuários.
- Suporte dinâmico a múltiplos repositórios simultâneos (MVP opera com 1 repositório configurado por ambiente).
- Execução remota de build/testes dentro da Cloudflare (testes rodam no cliente local ou GitHub Actions).
- Parser AST nativo multi-linguagem (MVP usa chunking estruturado por headers Markdown, blocos de código e janela com overlap + leitura exata de linhas via API).

## Riscos
- **Colisão de subagentes paralelos**: mitigado por Durable Object serializando `claim_task` com lease TTL e `file_locks`.
- **Timeout na indexação inicial de repositório grande**: mitigado por Cloudflare Queue processando em lotes por `blob_sha`.
- **Vazamento de segredos no índice semântico**: mitigado por denylist rígida na ingestão e validação de tamanho.
- **Escrita destrutiva na `main`**: mitigado por bloqueio programático no cliente GitHub impedindo commits na branch padrão. Push direto por `git`/`gh` local não é bloqueado (sem branch protection no plano Free); o release gate impede que ele chegue a produção e abre uma issue.
- **Pipeline sem Codex disponível**: plano inicial usa `skip_review=true` e concentra implementação/testes no Claude + UI/docs no Antigravity até eventual recarga do Codex.
