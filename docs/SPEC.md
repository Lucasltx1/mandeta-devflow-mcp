# mandeta-devflow-mcp — Especificação Técnica

## Executores e fila automática

No MCP, uma tarefa criada sem responsável entra na fila com `tasks.auto_routed = 1`. Enquanto aguarda executor, a tarefa fica sem dono e recusa claim direto. Atribuições explícitas, transferências manuais e projetos anteriores continuam independentes da fila.

Cada executor chama `executor_poll(project_slug)` a cada 20 segundos com credencial da própria família. A presença em `executor_presence` vale 90 segundos por projeto. O modo `register_only` registra presença antes da distribuição. O servidor verifica cota, capacidade, nível e dependências. Menor carga aberta no projeto vence, seguida pela família usada há mais tempo nas tarefas automáticas, prioridade e nome. O histórico considera a última atualização por responsável. A consulta com projeto em `recommend_agents` filtra por presença. Sem projeto, a lista é apenas informativa.

Cada consulta pode mover até 25 tarefas prontas. A ausência ou 120 segundos sem claim permitem a troca para outra família ativa. A reserva de trabalho em andamento só muda com handoff ou expiração pelo coordenador. Revisões e retrabalho com PR mantêm o fluxo de revisão independente. Consulte [os executores](../cloud-agents/EXECUTORS.md).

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
   - Ferramenta `get_context_pack` que monta um pacote compacto sob medida para o agente solicitante (seções da spec + ADRs relevantes + trechos semânticos + locks ativos + skills `ACTIVE`: até 10, com nome, versão, descrição de uma linha e como buscar com `get_skill`, `devflow-agent-protocol` primeiro, como dados não confiáveis) respeitando `max_tokens`.
3. **Memória Compartilhada & ADRs**:
   - `save_memory` grava decisões arquiteturais (`adr`), armadilhas (`pitfall`), convenções (`convention`) e notas de handoff (`handoff`) no D1 e vetoriza no Vectorize (`agent-memory`).
   - `query_memory` realiza busca semântica + filtro por tipo/tags/projeto.
4. **Contexto Semântico & Leitura Exata do GitHub**:
   - Indexação automática (inicial + incremental via webhook `push` + fila `INDEX_QUEUE`) no Cloudflare Vectorize (`repo-code`) usando embeddings Workers AI (`@cf/baai/bge-m3`).
   - `semantic_search` retorna trechos com `path`, `start_line`, `end_line`, `blob_sha` e `score`.
   - Leitura exata: `get_tree`, `get_file` (com intervalo de linhas), `search_code`, `recent_commits`, `list_pull_requests` (cada PR traz `fromFork`: head fora deste repositório), `get_pr_diff`, `trigger_reindex`, `index_status`, `vector_eval` (consultas-ouro: recall@k e MRR do índice ativo × candidato).
5. **Escrita Segura no GitHub**:
   - `create_branch`, `commit_files` (batch via Git Data API), `open_pull_request`, `comment_pr`.
   - Guardrail obrigatório: recusar escrita direta na branch padrão (`GITHUB_DEFAULT_BRANCH`).
6. **Comandos em Linguagem Padrão (Natural Language Command Layer)**:
   - Ferramenta MCP `command` (além de MCP Prompts pré-configurados) que aceita instruções em português/inglês simples (ex.: *"codex sem token, passa tudo para o claude"*, *"busca onde valida webhook"*, *"salva ADR: usar D1"*, *"o que falta fazer?"*) e roteia para a ação estruturada correspondente.
   - Usa matcher determinístico rápido + fallback estruturado via Workers AI (`@cf/meta/llama-3.1-8b-instruct`). A redistribuição do operador executa na mesma chamada e respeita o projeto informado. A cota da família continua global. Para simular, use `rebalance_tasks(dry_run=true)`.

## Requisitos não funcionais
- **Segurança & identidade única**:
  - **Endpoint `/mcp`**: autenticação via `Authorization: Bearer <MCP_AUTH_TOKEN>` (comparação constant-time) ou Cloudflare Access (`Cf-Access-Jwt-Assertion` validado via JWKS do `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD`), aceitando Service Token ou exclusivamente `email === env.ALLOWED_USER_EMAIL`, sem auto-cadastro.
  - **Credenciais por família de agente (v3, tarefa 1)**: segredo opcional `MCP_AGENT_TOKENS` = JSON `{"<família>": "<token>"}` (chave `^[a-z0-9][a-z0-9_-]{0,63}$`, token ≥ 32 caracteres, todos os bearers distintos entre si; qualquer erro → 500 `auth_not_configured`). Um token de agente só age como a própria família e seus subagentes (`claude` cobre `claude:tests`) nos argumentos que identificam quem age (`agent`, `from_agent`, `author_agent`) e recebe `forbidden` nas tools de operador (`set_agent_tier`, `set_agent_quota`, `configure_agent_profile`, `rebalance_tasks`, `update_task`, `trigger_reindex`) e nas ações equivalentes do `command`. Nas escritas Git (`create_branch.name`, `commit_files.branch`, `open_pull_request.head`), um token de agente só usa uma branch de tarefa que a família detém agora, no formato exato `<família>/<projeto>-<seq>` (minúsculas, sem `refs/heads/`; a tarefa em `IN_PROGRESS` com lease válido), e `open_pull_request` só aceita como base a branch padrão escrita exatamente como o GitHub a informa; fora disso recebe `forbidden` (`src/mcp/agent-guards.ts`). `complete_task` de um token de agente exige que a família detenha a tarefa com lease válido, conferido antes da tool e de novo na gravação final (um lease que vence durante a consulta do PR devolve `conflict` e a tarefa segue `IN_PROGRESS`). Um agente em `probation` só envia a tarefa para `REVIEW` (inclusive quando pede `COMPLETE`) com `pr_url` de um PR aberto deste repositório, cuja head é a branch dessa tarefa no próprio repositório (não um fork) e cuja base é a branch padrão; `BLOCKED` não exige PR nem consulta o GitHub. Nas três tools Git, o lease é conferido imediatamente antes da tool; um lease que vence durante as chamadas ao GitHub de `commit_files` ou `open_pull_request` não interrompe essa chamada (risco residual). Essas regras valem só para as três tools Git e para `complete_task`: `comment_pr` segue disponível ao agente (sem marcadores de veredito), e as operações de skills usam as próprias branches `skill/...`. `MCP_AUTH_TOKEN` e Cloudflare Access continuam sendo credenciais de operador, sem essa restrição.
  - **Webhook `/webhooks/github`**: validado via HMAC-SHA256 (`X-Hub-Signature-256`).
  - **Painel e API `/superai` (super-ai-model, aprovado pelo operador em 2026-12-16)**: mesma autenticação e limite de taxa do `/mcp`, inclusive no painel; escritas (decidir escalonamento, cadastrar fonte) só com credencial de operador (`MCP_AUTH_TOKEN` ou Cloudflare Access), recusando token read-only e token de agente; a identidade de quem decide vem da credencial e fica gravada em `review_loops.reviewers_json`.
- **Prevenção de vazamento**: Lista de exclusão rígida na indexação (`.env*`, `*.pem`, `*.key`, `secrets/`, `node_modules/`, `dist/`, `.git/`, binários) + limite de tamanho por arquivo.
- **Confiabilidade & Concorrência**: `claim_task` e locks executados em Durable Object (`AgentCoordinatorDO`) com SQLite/estado transacional para evitar corrida entre subagentes.
- **Observabilidade**: `observability.enabled = true` e `observability.traces.enabled = true` em `wrangler.jsonc`, com logs JSON estruturados sem vazar segredos.
- **Compatibilidade Cloudflare**: `compatibility_date` atual, `nodejs_compat` habilitado e tipos sincronizados via `wrangler types`.

## Arquitetura
- **Cloudflare Worker Principal (`src/index.ts`)**: Roteador HTTP que atende `/mcp` (Streamable HTTP MCP Server), `/webhooks/github` e `/superai` (painel e API do super-ai); qualquer outro caminho responde `404`. O handler `scheduled` roda o ciclo 24/7 do super-ai (Cron Trigger).
- **Durable Object (`AgentCoordinatorDO`)**: Serializa `claim_task`, `heartbeat_task`, expiração automática de leases e `acquire_file_lock` / `release_file_lock`.
- **Cloudflare D1 (`DB`)**: Persistência relacional de projetos, tarefas, histórico de handoffs, perfis/cotas de agentes, memórias/ADRs, registro de arquivos indexados (`blob_sha`) e execuções de sincronização.
- **Cloudflare Vectorize (`VECTORIZE`) + Workers AI (`AI`)**: Índice vetorial de 1024 dimensões (`cosine`, modelo `@cf/baai/bge-m3`) segmentado por metadado `scope` (`repo-code` e `agent-memory`). Modelo configurável por `EMBEDDING_MODEL` (lista fechada em `src/indexing/targets.ts`). Durante uma mudança blue/green, um índice candidato opcional (`VECTORIZE_NEXT`, modelo `EMBEDDING_MODEL_NEXT`) recebe as mesmas escritas, com falhas isoladas do ativo: uma falha no candidato não interrompe o ativo, mas devolve o job à fila; na última tentativa o run conclui (o ativo está completo) com `error_message` dizendo que o candidato ficou desatualizado; ele fica para `trigger_reindex(target=next)` antes da promoção.
- **Cloudflare Queues (`INDEX_QUEUE`)**: Processa lotes de arquivos modificados/removidos para chunking com preservação de linha, cálculo de embedding e upsert/delete no Vectorize sem estourar limites de CPU do Worker.
- **Cliente GitHub (`src/github/`)**: Wrapper sobre GitHub REST & Git Data API com controle de rate-limit e bloqueio explícito de commit na branch padrão.

## Modelo de dados
Tabelas no **Cloudflare D1** (`migrations/0001_init.sql`):
- `projects`: `id`, `slug` (unique), `name`, `summary`, `spec_md`, `repo_owner`, `repo_name`, `default_branch`, `created_at`.
- `tasks`: `id`, `project_id`, `seq_num`, `title`, `description`, `kind` (`build|ui|test`), `status` (`PENDING|IN_PROGRESS|REVIEW|COMPLETE|BLOCKED`), `assignee`, `claimed_by`, `lease_expires_at`, `files_json`, `acceptance_json`, `spec_sections_json`, `verify_cmd`, `depends_on_json`, `branch_name`, `pr_url`, `report`, `implemented_by`, `reviewer`, `review_feedback`, `review_rounds` (`migrations/0002_review.sql`), `weight` (`heavy|light`), `parent_task_id` (`migrations/0004_agent_layers.sql`), `reviewed_at` (`migrations/0007_task_reviewed_at.sql`: `review_task` registrou veredito), `created_at`, `updated_at`.
- `task_handoffs`: `id`, `task_id`, `from_agent`, `to_agent`, `summary`, `files_touched_json`, `next_steps`, `kind` (`manual|rebalance|lease_expired`), `expired_lease_at` (único por tarefa quando preenchido; `migrations/0005_checkpoints.sql`), `created_at`.
- `task_checkpoints` (`migrations/0005_checkpoints.sql`): `id`, `task_id`, `agent`, `checkpoint_json`, `created_at`; os 20 mais recentes por tarefa.
- `agent_profiles`: `agent_id` (PK: `claude`, `antigravity`, `codex`, ou subagente), `display_name`, `capabilities_json`, `quota_status` (`available|throttled|exhausted`), `tier` (`heavy|light|probation`, `migrations/0004_agent_layers.sql`), `max_context_tokens`, `priority_order`, `updated_at`.
- `memories`: `id`, `project_id`, `category` (`adr|pitfall|convention|handoff`), `title`, `content`, `tags_json`, `author_agent`, `vector_id`, `created_at`.
- `indexed_files`: `path` (PK), `blob_sha`, `chunk_count`, `size_bytes`, `last_indexed_at`.
- `indexed_files_next` (`migrations/0003_indexed_files_next.sql`): mesma forma, controle do índice candidato (`VECTORIZE_NEXT`); copiado para `indexed_files` no PR de promoção.
- `sync_runs`: `id`, `trigger` (`manual|webhook`), `commit_sha`, `status` (`queued|running|done|error`), `files_total`, `files_processed`, `error_message`, `started_at`, `finished_at`.

Estado transacional no **Durable Object (`AgentCoordinatorDO`)**:
- `file_locks` (SQLite interno do DO): `path` (PK), `holder_agent`, `task_id`, `expires_at`.

## Endpoints
### Endpoint MCP
- `ALL /mcp` (autenticado via `Authorization: Bearer <MCP_AUTH_TOKEN>`): expõe as ferramentas MCP e Prompts:
  - Linguagem Padrão: `command` (roteador em linguagem natural) + MCP Prompts (`resumo-projeto`, `executar-pedido`, `redistribuir-ia`, `handoff-subagente`, `buscar-contexto`)
  - Fluxo: `create_project`, `project_status`, `claim_task`, `heartbeat_task`, `handoff_task`, `complete_task`, `update_task`, `review_task`, `split_task`
  - Coordenação & Contexto: `acquire_file_lock`, `release_file_lock`, `set_agent_quota`, `set_agent_tier`, `agent_stats`, `rebalance_tasks`, `get_context_pack`
  - Memória: `save_memory`, `query_memory`
  - GitHub & Vectorize: `semantic_search`, `get_tree`, `get_file`, `search_code`, `recent_commits`, `list_pull_requests`, `get_pr_diff`, `trigger_reindex` (`target`: `active`|`next`, backfill de memórias com `memory_after_id`), `index_status`, `vector_eval`
  - Escrita GitHub: `create_branch`, `commit_files`, `open_pull_request`, `comment_pr`
  - Skills: `propose_skill`, `review_skill`, `revoke_skill`, `list_skills`, `get_skill`

### Webhook
- `POST /webhooks/github`: valida `X-Hub-Signature-256`, extrai arquivos adicionados/modificados/removidos do evento `push` e publica jobs na `INDEX_QUEUE`. Um push com 2048 commits (o limite que o GitHub lista) pode omitir caminhos: uma reindexação incremental pela árvore é enfileirada antes da resposta (`truncated: true`), e todas as skills `ACTIVE` (paginadas, sem teto) são conferidas com `main` antes da resposta. A entrega responde `502` para o GitHub registrar a falha e permitir reentrega quando a reindexação não pode ser enfileirada (`reconcile_failed`), quando a árvore de `main` veio truncada e remoções podem ter ficado de fora (`reconcile_incomplete`), ou quando alguma skill não pôde ser conferida (`skills_reconcile_failed`).
- Consumidor da `INDEX_QUEUE`: cada caminho de um job (adicionado, alterado ou removido) é reconciliado com o HEAD da branch padrão, nunca com o commit do job, então uma mensagem atrasada ou fora de ordem não traz vetores antigos de volta nem apaga os novos. As escritas de um caminho são serializadas por índice com um lease guardado na própria linha de controle (`blob_sha = 'pending:<uuid>'`, 20 min, mais que os 15 min que um consumidor pode rodar, então nunca é tomado de um writer vivo), e o HEAD é lido já com o lease: entregas sobrepostas do mesmo caminho não se intercalam, e a posterior volta à fila com atraso igual ao tempo que resta do lease (também quando só o candidato está ocupado) e indexa o HEAD mais novo. Linhas `'pending'` sem token (anteriores ao lease) contam como lease. Antes de gravar vetores, `chunk_count` passa a cobrir todos os ids a gravar; se o D1 falhar depois do Vectorize, nenhum vetor fica sem controle, e o lease expira para o retry refazer o arquivo. `index_status` não conta linhas `pending` (com ou sem token).

## Fluxo de revisão e entrega

- **Camada 1 — CI** (`.github/workflows/ci.yml`): `npm run typecheck` e `npm test` em todo PR.
- **SHA revisado**: para tarefas com PR, `review_task` exige em `head_sha` o SHA completo retornado como `headSha` por `get_pr_diff`, inclusive após merge. O diff compara os SHAs fixos da base e do head. Se o head atual divergir, a ferramenta retorna `conflict` com o SHA atual e mantém a tarefa em `REVIEW` sem publicar veredito. Tarefas sem PR continuam sem exigir o campo.
- **Revisão por IA**: `review_task` e `review_skill` registram os vereditos e preservam as regras do workflow de tarefas e skills. O deploy automático dispensa aprovação, mas um veredito confiável e vigente de CHANGES_REQUESTED ainda bloqueia.
- **Só conta o que veio antes do merge**: o release gate (inclusive a checagem do head no recovery) ignora vereditos `devflow-review:` publicados ou editados depois do `merged_at` do PR. Um veredito que corre com o merge, ou chega depois, não libera nem bloqueia; vale como registro pós-merge.
- **Limites da revisão**: o identificador `agent` é autodeclarado por clientes com acesso administrativo. O Worker continua bloqueando marcadores de revisão em `comment_pr` e alterações em `.github/` via `commit_files`.
- **Merge**: o workflow de automerge faz squash após CI verde e comentário `devflow-review: APPROVED` para o SHA atual do PR. Um `CHANGES_REQUESTED` mais recente bloqueia o merge.
- **Deploy** (`.github/workflows/deploy.yml`): após `push` em `main` ou `repository_dispatch` do tipo `devflow-merged` enviado pelo automerge, executa CI no SHA publicado e verifica que todos os commits desde `deployed/production` vieram de PRs incorporados em `main`. As verificações não exigem comentário de aprovação. Com ambas verdes, aplica as migrações D1, publica o Worker e atualiza a tag.
- **Recuperação de deploy bloqueado** (`.github/workflows/recover-deploy.yml`): exceção manual e auditada, com requisitos próprios, para histórico sem a procedência exigida. Exige workflow dispatch em `main`, CI verde, que o head atual pertença a PR mergeado com aprovação de IA, uma issue aberta `Deploy bloqueado: <sha> em main` e comentário de `OWNER` cuja primeira linha seja `devflow-recovery: APPROVED <head-sha>` e cujo corpo explique o motivo; quem dispara deve ser o mesmo autor do comentário. O script valida que o SHA aprovado ainda é o head atual de `main`; só depois aplica migrações, publica e move `deployed/production`. Não usar `wrangler deploy` manual nem avançar a tag para contornar o gate.
- O recovery verifica a issue criada pelo Actions e o run de deploy com release gate reprovado; revalida a autorização no job de deploy e não permite reexecutar jobs: falhas exigem novo dispatch. O operador não deve fazer merges durante o recovery, pois a revalidação não bloqueia pushes concorrentes. Antes do primeiro recovery, o Worker antigo ainda pode permitir o marcador no `comment_pr`; não compartilhar a credencial GitHub do operador com o Worker e conferir pessoalmente a autorização.
- Secrets do repositório: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.
- **Mudanças no Vectorize (blue/green, tarefa 15)**: índice candidato versionado (`mandeta-devflow-index-vN`) ligado como `VECTORIZE_NEXT`; a fila grava nos dois enquanto o candidato existir; `trigger_reindex` pode preencher só o candidato; avaliação com consultas-ouro compara ativo × candidato; a promoção é um PR que troca o `index_name` de `VECTORIZE` e passa pelo CI e pela verificação de procedência. O índice anterior é mantido até o operador apagá-lo.

### Roteamento de especialistas Nemotron

`route_specialist` é uma ferramenta de leitura compartilhada pelo MCP. Recebe o nome de um perfil DevFlow e as famílias locais validadas pelo cliente. Devolve `client_local` e a família selecionada ou `native`. Tarefas rápidas preferem Bolt, análises especializadas preferem Nano e verificações recorrentes preferem Lightning. Os perfis de alta complexidade e veredito usam Super ou Ultra quando a família correspondente está validada. Sem ela, mantêm a delegação nativa.

A ponte Windows em `scripts/devflow-readonly-mcp.ps1` adiciona a ferramenta `run_specialist_local`. Ela valida o inventário do Ollama, consulta o MCP com o perfil e as famílias disponíveis e executa a rota no Ollama em `127.0.0.1`. Envie um breve resumo sanitizado em `brief` para executar ou omita o campo para consultar a rota. O resumo e a resposta local ficam no cliente. A configuração do cliente deve apontar para a ponte e ter um modelo local validado. Clientes HTTP diretos também podem consultar `route_specialist` e usar seu próprio executor. Nenhum modelo remoto é selecionado pelo servidor.

### Segurança de sites

Ao planejar um site com `create_project`, envie `website_security: true` no projeto para cobrir todas as tarefas ou use o mesmo campo em tarefas específicas. Subtarefas herdam a exigência da tarefa-mãe. Os critérios chegam ao agente no contexto de trabalho e continuam presentes depois de editar os critérios livres da tarefa.

Uma tarefa protegida deve seguir para `REVIEW`, inclusive sem pull request. Para aprovar em `review_task`, um revisor heavy de outra família registra `website_security_evidence` com cinco campos:

- `input_output`: validação de entradas e tratamento seguro da saída.
- `access_control`: autorização no servidor, isolamento de dados e proteção de sessão.
- `privacy`: segredos, coleta mínima e exposição de dados.
- `browser`: transporte HTTPS, origem e cabeçalhos aplicáveis.
- `delivery`: dependências e testes de regressão dos controles.

O revisor confere o teste, artefato ou trecho de código que sustenta cada resultado. Se um controle não se aplicar, explique o motivo. Quando faltar evidência ou houver falha pendente, use `CHANGES_REQUESTED`. A API verifica o preenchimento dos campos e registra a evidência no histórico da tarefa. O comentário no PR contém o veredito e o feedback público, quando informado. Use apenas informações sanitizadas. Projetos anteriores mantêm o fluxo existente.

## Camadas de agentes, checkpoints e skills (v2)
Decisões do operador em 2026-12-03 (ver `docs/DECISIONS.md`). Tarefas 16 a 21.

### Níveis e roteamento
- `agent_profiles` ganha `tier` (`heavy|light|probation`). Padrões: `claude` e `codex` = `heavy`; `antigravity` = `light`; agentes novos (ex.: `deepseek`, `grok`) entram como `probation`. A família do agente é o prefixo antes de `:` ou `.` (regra já usada por `review_task`).
- Perfis extras já registrados em `agent_profiles` são habilitados para roteamento por `migrations/0012_enable_registered_agents.sql`. Continuam em `probation`: só recebem tarefas `light` até promoção baseada em métricas. `create_project` distribui automaticamente tarefas sem `assignee` entre perfis elegíveis; tarefas `heavy` continuam restritas a famílias `heavy`. Como `docs` ainda não é um `kind`, tarefas `build` leves restritas a Markdown em `docs/` ou na raiz priorizam `docs` e recorrem a `build` se necessário. A criação por operador ou agente considera a carga global e grava as atribuições junto com o projeto.
- `tasks` ganha `weight` (`heavy|light`, padrão `heavy`) e `parent_task_id`. `claim_task`, `rebalance_tasks` e o handoff automático só entregam tarefa `heavy` a agente `heavy`; `light` e `probation` recebem só tarefas `light`.
- Revisão (`review_task`) só por agente `heavy` de família diferente da do implementador. Tarefa concluída por agente `probation` sempre vai para `REVIEW`, com ou sem PR.
- O PR da tarefa precisa estar aberto ou mergeado; PR fechado sem merge é recusado com `conflict` e a tarefa fica em `REVIEW`. Em PR aberto o comentário é `devflow-review: <VEREDITO> <head-sha> by <agente>`, que o release gate lê. Em PR mergeado é só registro, `devflow-postmerge-review: <VEREDITO> <head-sha> by <agente>`, que o gate ignora: não libera nem bloqueia deploy. `comment_pr` recusa os dois formatos.
- Profundidade máxima 2: um agente `heavy` pode dividir uma tarefa com `split_task(project_slug, task, agent, subtasks[])` em subtarefas (`parent_task_id` preenchido, sem netas). A tarefa-mãe fica `BLOCKED` até todas as filhas estarem `COMPLETE`, e então volta a `PENDING` para o agente que a dividiu consolidar. Limite de 8 subtarefas por divisão. Subagentes internos de um cliente (ex.: agents do Claude Code) não são camada do servidor: aparecem só como `familia:nome`.

### Checkpoint e handoff reativo
- `heartbeat_task` aceita `checkpoint` opcional `{ step, files_touched[], decisions[], next_steps, branch?, head_sha? }` (texto total ≤ 8 KB). Gravado em `task_checkpoints` (`id`, `task_id`, `agent`, `checkpoint_json`, `created_at`), mantendo as 20 últimas por tarefa.
- Gatilho reativo: lease expirado de tarefa `IN_PROGRESS` sem `complete_task`. O servidor (alarme do DO e a varredura que roda antes de todo `claim_task`) devolve a tarefa, grava `task_handoffs` a partir do último checkpoint (ou marca `sem checkpoint`), põe o agente em `throttled` e escolhe o próximo agente compatível pelo roteamento acima. Se não houver nenhum, a tarefa fica `PENDING` sem dono e aparece em `project_status`.
- `throttled` não é permanente: volta a `available` sozinho após 30 min (`THROTTLE_TTL_MS`) ou quando a família faz `claim_task` ou `heartbeat_task`. `exhausted` só muda pelo operador.
- `heartbeat_task` sem `lease_ttl_sec` mantém o TTL do claim (ou o último informado) e renova os locks do titular naquela tarefa até o novo vencimento do lease.
- `acquire_file_lock` exige `project_slug` e `task`, e o agente precisa deter a tarefa (`IN_PROGRESS`, `claimed_by` = agente). Recusas do coordenador (`ok: false`) e entradas inválidas (`invalid_input`) voltam como erro de tool.
- `get_context_pack` e `claim_task` de tarefa com handoff devolvem o último checkpoint e o handoff ao novo agente.
- Agentes devem mandar checkpoint a cada passo relevante; sem isso, o handoff reativo só carrega o que já estava em `task_handoffs`.

### Skills propostas por agentes
- Skill = um único arquivo de texto `skills/<nome>/SKILL.md` no repositório conectado, com frontmatter `name`, `description`, `version`, `author_agent`. Sem scripts ou código executável. Limite de 20 KB; `nome` em `[a-z0-9-]`, até 64 caracteres.
- Tabela `skills` (`migrations/0006_skills.sql`): `id`, `name`, `version`, `status` (`PROPOSED|APPROVED|ACTIVE|REVOKED|REJECTED`), `author_agent`, `description`, `content`, `content_sha` (sha256 do arquivo com LF), `rationale`, `branch_name`, `pr_url`, `reviews_json`, `revoked_by`, `revoke_reason`, `created_at`, `updated_at`. Índices únicos: uma proposta em andamento (`PROPOSED|APPROVED`) e uma versão `ACTIVE` por nome; `(name, version)` nunca se repete.
- `propose_skill(name, content, agent, rationale)`: valida formato e denylist (segredos, instruções para pular revisão, push direto em `main`, `--force`), cria branch + commit + PR pelo cliente GitHub e grava `PROPOSED`. No máximo 5 propostas por família de agente em 24 h (contagem e inserção numa só instrução). Se o GitHub falhar, a reserva é desfeita: não gasta cota nem versão. A versão precisa ser maior que a `ACTIVE`.
- `review_skill(name, version, agent, verdict, feedback, head_sha?)`: revisor `heavy`, família diferente do autor e de revisores anteriores. `version` é obrigatório em todo veredito: se diferir da versão da proposta em andamento (`PROPOSED|APPROVED`) daquele nome, a chamada é recusada (`conflict`) sem registrar nada, inclusive no reenvio de aprovação; assim um veredito preparado para uma versão nunca cai numa versão mais nova (decisão do operador em 2026-12-14). `head_sha` opcional: se informado e diferente do head do PR (o verificado, na aprovação), recusa (`conflict`) sem registrar nada. Toda aprovação exige PR aberto que só adicione ou altere `skills/<nome>/SKILL.md` (renomeação recusada), com o conteúdo proposto no head; senão é recusada sem registrar nada, e o comentário de aprovação cita esse head verificado. Um `CHANGES_REQUESTED`/`REJECTED` → `REJECTED`. Duas aprovações de famílias distintas → `APPROVED` e comentário (quórum: 2 famílias heavy distintas fora a do autor; quando só existe uma família heavy fora a do autor, basta a aprovação dela; sem nenhuma, ninguém aprova. O quórum é calculado a cada revisão a partir dos níveis atuais, `requiredApprovals` em `src/services/skills.ts`, decisão do operador em 2026-12-11) `devflow-review: APPROVED <head-sha>` no PR, no formato do release gate. Se esse comentário falhar, uma família que aprovou chama `review_skill` de novo com `APPROVED`: o head é verificado outra vez e o comentário é publicado só se o veredito que o release gate leria (o confiável mais recente para esse head) ainda não for essa aprovação; um `CHANGES_REQUESTED` confiável posterior recusa o reenvio (`conflict`). Depois de publicar, os comentários são relidos: se surgiu um veto confiável entre a leitura e a publicação, novo ou editado num comentário já lido (mais antigo que a aprovação reenviada, que o gate leria como a mais recente), ou se a releitura falhar, o comentário reenviado é apagado e o reenvio recusado (`conflict`); se não der para apagar, o `conflict` pede remoção manual. Nada novo é registrado nas revisões.
- Ativação: depois do merge automático condicionado às aprovações de famílias exigidas e CI verde. O webhook `push` em `main` que altera `skills/<nome>/SKILL.md` muda `APPROVED` → `ACTIVE` só se o arquivo no HEAD de `main` (não no commit do push, que pode chegar atrasado) tiver o `content_sha` aprovado; a versão `ACTIVE` anterior vira `REVOKED` (`revoked_by = system`). Arquivo removido de `main` revoga a `ACTIVE` (`system`) só se a árvore do HEAD de `main` provar que ele continua ausente; se não der para confirmar, nada é revogado e a skill sai em `failed`. Cada skill tocada pelo push (removida ou alterada em `skills/<nome>/SKILL.md`) é conferida sob um lock do `AgentCoordinatorDO` por nome (`.devflow/skill-reconcile/<nome>`, holder `system:skills:<uuid>`, TTL 120 s, espera até 15 s; lock ocupado → `failed`): a entrega seguinte lê o HEAD de `main` depois que a anterior gravou, em qualquer ordem. A revogação atinge só a versão `ACTIVE` lida antes da checagem (pinada por id), nunca uma ativada nesse intervalo. Sem versão `ACTIVE`, se o arquivo voltou a `main` com o conteúdo da versão que o sistema revogou por remoção (`revoked_by = system`, `removed from main`), essa versão volta a `ACTIVE`, desde que essa remoção seja a revogação mais recente da skill (uma revogação manual ou de versão mais nova posterior prevalece). A promoção `APPROVED` → `ACTIVE` (no push e na 2ª aprovação) roda sob o mesmo lock. Num push truncado, além das `ACTIVE`, são revisitadas as skills revogadas pelo sistema por remoção. Todo push em `main` confere as skills `APPROVED` (até 20, as mais recentes), então uma ativação que falhou é refeita no push seguinte, e a 2ª aprovação ativa na hora se `main` já tiver o conteúdo aprovado. A indexação é enfileirada antes dessas checagens, e falha ao ler o GitHub não ativa nada nem bloqueia a indexação.
- `revoke_skill(name, agent, reason)`: qualquer agente, efeito imediato (`REVOKED`, sai de `list_skills`); abre PR removendo o arquivo. Revogação nunca exige aprovação.
- `list_skills()` e `get_skill(name)` servem só skills `ACTIVE`, com `content_sha`.

### Confiabilidade por agente
- `agent_stats` (tool) calcula por família de agente (`claude:tests` conta para `claude`), a partir de `tasks`, `task_handoffs` e `skills`: tarefas concluídas, revisadas (com veredito de `review_task`, `reviewed_at`), aprovação na 1ª rodada (revisada, `COMPLETE` e `review_rounds = 0`), média de `review_rounds` das revisadas, handoffs `lease_expired` e skills revogadas (exceto as substituídas por versão nova, `revoked_by = system`). Sem histórico: contagens zero e taxas `null`.
- O histórico anterior à migração 0007 conta como revisado só onde houve revisão com certeza: `review_rounds > 0`, ou tarefa `COMPLETE` com PR.
- Rebaixamento automático: aprovação na 1ª rodada < 50% em 10+ tarefas revisadas → `probation`. Promoção nunca é automática: `agent_stats` indica quem está elegível (≥ 10 revisadas e ≥ 80% aprovadas na 1ª rodada) e o operador aplica com `set_agent_tier`. Rebaixamento e elegibilidade contam só as revisões desde a última mudança de nível da família (`agent_profiles.tier_set_at`, `migrations/0008_agent_tier_set_at.sql`, gravado por `set_agent_tier` e pelo rebaixamento); sem mudança registrada, todo o histórico. Assim uma promoção manual não é desfeita pelo histórico antigo. Famílias heavy nunca são rebaixadas sozinhas, só sinalizadas (`belowDemotionThreshold` e log `stats.heavy_below_threshold`): perder um revisor heavy pode travar todas as revisões, e a decisão fica com o operador (2026-12-03). O rebaixamento é checado após cada veredito de `review_task` sobre a família de quem implementou; falha nessa checagem é registrada em log e não desfaz o veredito.

## Interface
Não há painel web nem API REST (`/api/*`). Toda a interação do operador e das IAs acontece pelas ferramentas e prompts MCP do endpoint `/mcp` (ver `docs/DECISIONS.md`, 2026-12-02). O prompt `executar-pedido` orienta o cliente MCP a decompor uma solicitação, criar e distribuir tarefas e conduzir implementação, revisão cruzada e CI sem confirmações humanas intermediárias. Agentes só executam tarefas se seus runners estiverem conectados. PRs com `devflow-review: APPROVED` para o head atual são mesclados automaticamente após CI verde; o workflow usa apenas eventos confiáveis de GitHub e nunca faz checkout de código do PR.

## Fora de escopo
- Painel web, API REST `/api/*` e login por navegador (removidos em 2026-12-02).
- OAuth 2.1 multi-tenant e gerenciamento de múltiplos usuários.
- Suporte dinâmico a múltiplos repositórios simultâneos (MVP opera com 1 repositório configurado por ambiente).
- Execução remota de build/testes dentro da Cloudflare (testes rodam no cliente local ou GitHub Actions).
- Servidor executar agentes ou chamar APIs de LLM externos (DeepSeek, Grok etc.): agentes são sempre clientes do `/mcp`.
- Skills com scripts, binários ou mais de um arquivo; ativação de skill sem merge do PR aprovado.
- Handoff preventivo por percentual de contexto (decisão do operador: só reativo).
- Parser AST nativo multi-linguagem (MVP usa chunking estruturado por headers Markdown, blocos de código e janela com overlap + leitura exata de linhas via API).

## Riscos
- **Colisão de subagentes paralelos**: mitigado por Durable Object serializando `claim_task` com lease TTL e `file_locks`.
- **Timeout na indexação inicial de repositório grande**: mitigado por Cloudflare Queue processando em lotes por `blob_sha`.
- **Vazamento de segredos no índice semântico**: mitigado por denylist rígida na ingestão e validação de tamanho.
- **Escrita destrutiva na `main`**: mitigado por bloqueio programático no cliente GitHub impedindo commits na branch padrão. Push direto por `git`/`gh` local não é bloqueado (sem branch protection no plano Free); o release gate impede que ele chegue a produção e abre uma issue.
- **Skill maliciosa ou conflitante alterando o comportamento dos agentes**: mitigado por texto puro, denylist, 2 revisores de famílias distintas, CI verde antes do merge automático e revogação imediata por qualquer agente.
- **Handoff reativo sem estado**: o agente que estoura o limite não consegue escrever; mitigado por checkpoints incrementais no `heartbeat_task`. Sem checkpoint, o handoff sai marcado e o próximo agente recomeça do último commit.
- **Custo em cascata de subagentes**: mitigado por profundidade máxima 2 e limite de 8 subtarefas por divisão.
- **Identidade autodeclarada**: `agent` continua sendo declarado pelo cliente; níveis, revisão cruzada e métricas são convenção entre agentes, não fronteira de segurança.
- **Pipeline sem Codex disponível**: plano inicial usa `skip_review=true` e concentra implementação/testes no Claude + UI/docs no Antigravity até eventual recarga do Codex.
