# PLAN - mandeta-devflow-mcp

Gerado a partir de tasks.json. Para alterar, use update_task ou edite tasks.json.

## 1. Bootstrap Cloudflare Worker, Wrangler e schema D1  [complete] -> claude  (build)
Justificativa Claude: configuracao multi-binding Cloudflare Workers e schema relacional D1 com migracoes SQLite. Cria package.json, tsconfig.json, wrangler.jsonc e migrations/0001_init.sql.
Arquivos: package.json, tsconfig.json, wrangler.jsonc, migrations/0001_init.sql, .gitignore
Criterios de aceitacao:
- package.json com scripts dev, typegen, test e deploy configurados
- wrangler.jsonc valido com bindings DB, VECTORIZE, AI, INDEX_QUEUE, COORDINATOR_DO, ASSETS e observability.enabled=true e observability.traces.enabled=true
- migrations/0001_init.sql cria todas as tabelas e indices do Modelo de dados e aplica sem erros em D1 local
Verificar: npx wrangler d1 migrations apply mandeta-devflow-db --local && npx tsc --noEmit
Depende de: nada

## 2. Auth middleware, logger estruturado e Durable Object de coordenacao  [complete] -> claude  (build)
Justificativa Claude: seguranca (Cloudflare Access JWT + cookie HttpOnly persistente travado em email unico + Bearer timing-safe) e concorrencia atomica no Durable Object. Implementa src/auth.ts, src/env.ts, src/do/coordinator.ts e src/logger.ts.
Arquivos: src/auth.ts, src/env.ts, src/do/coordinator.ts, src/logger.ts
Criterios de aceitacao:
- Middleware aceita Cloudflare Access JWT (Cf-Access-Jwt-Assertion via JWKS) estritamente para ALLOWED_USER_EMAIL, cookie HttpOnly persistente de 30 dias (assinado HMAC-SHA256) e Bearer MCP_AUTH_TOKEN constant-time em /mcp
- Qualquer email diferente de ALLOWED_USER_EMAIL e bloqueado com 403 e nao existe endpoint/fluxo de cadastro de novos usuarios
- AgentCoordinatorDO garante claim_task atomico com lease_ttl_sec e libera leases expirados
- acquire_file_lock impede colisao entre agentes diferentes no mesmo path e respeita release/TTL
Verificar: npx tsc --noEmit
Depende de: 1

## 3. Cliente GitHub leitura/escrita protegida e webhook HMAC  [complete] -> claude  (build)
Justificativa Claude: integracao externa GitHub Git Data API, HMAC-SHA256 e guardrails de escrita protegida. Implementa cliente GitHub e handler de webhook.
Arquivos: src/github/client.ts, src/github/webhook.ts, src/github/types.ts
Criterios de aceitacao:
- Leitura funciona para getTree, getFile com slice de linhas, searchCode, recentCommits, listPullRequests e getPrDiff
- commitFiles e createBranch bloqueiam explicitamente qualquer escrita direta na GITHUB_DEFAULT_BRANCH
- POST /webhooks/github valida X-Hub-Signature-256 via HMAC-SHA256 e rejeita assinatura invalida com 401
Verificar: npx tsc --noEmit
Depende de: 2

## 4. Pipeline de chunking, embeddings Workers AI e fila Vectorize  [complete] -> claude  (build)
Justificativa Claude: pipeline assincrono em Cloudflare Queues, chunking com preservacao de linhas e filtro anti-vazamento de segredos. Implementa indexador e consumer de fila.
Arquivos: src/indexing/filter.ts, src/indexing/chunker.ts, src/indexing/queue-consumer.ts, src/indexing/search.ts
Criterios de aceitacao:
- Denylist bloqueia .env*, *.pem, *.key, secrets/, node_modules/, dist/ e binarios antes de gerar embeddings
- Chunker preserva path, start_line, end_line e blob_sha em cada chunk para repo-code
- Consumer da INDEX_QUEUE faz upsert no Vectorize via Workers AI (@cf/baai/bge-m3) e atualiza indexed_files e sync_runs no D1
Verificar: npx tsc --noEmit
Depende de: 3

## 5. Servicos de fluxo, handoff, memoria e redistribuicao de IAs  [complete] -> claude  (build)
Justificativa Claude: logica de negocio de handoff, redistribuicao por capacidade/cota, Context Pack e interpretador de comandos em linguagem padrao. Implementa workflow, memory, rebalancer, context-pack e command-interpreter.
Arquivos: src/services/workflow.ts, src/services/memory.ts, src/services/rebalancer.ts, src/services/context-pack.ts
Criterios de aceitacao:
- claim_task, heartbeat_task, handoff_task, complete_task e update_task atualizam D1/DO e validam dependencias entre tarefas
- save_memory persiste no D1 e vetoriza no Vectorize (agent-memory) e query_memory retorna resultados ordenados por relevancia
- set_agent_quota e rebalance_tasks redistribuem tarefas pendentes para agente apto; get_context_pack respeita max_tokens
- command-interpreter traduz comandos em linguagem padrao (PT/EN) via regras deterministicas + fallback Workers AI para acoes estruturadas com preview/confirm em mutacoes sensiveis
Verificar: npx tsc --noEmit
Depende de: 4

## 6. Servidor MCP Streamable HTTP e API REST do painel  [complete] -> claude  (build)
Justificativa Claude: implementacao completa do servidor MCP Streamable HTTP (com tool command + prompts) e camada REST/Auth unificada no Worker principal.
Arquivos: src/mcp/server.ts, src/api/routes.ts, src/index.ts
Criterios de aceitacao:
- Endpoint /mcp registra todas as ferramentas da SPEC incluindo tool command (linguagem padrao) e MCP Prompts pre-configurados
- Rotas /api/auth/me, /api/auth/login (somente ALLOWED_USER_EMAIL + cookie 30d), /api/auth/logout, /api/command, /api/dashboard, /api/agents/:agentId/quota, /api/tasks/:taskId/rebalance, /api/memories e /api/index/* funcionam autenticadas
- Worker principal integra fetch, queue consumer e export da classe AgentCoordinatorDO
Verificar: npx tsc --noEmit
Depende de: 5

## 7. Shell do painel web, design system e auth da UI  [complete] -> antigravity  (ui)
Cria shell visual do painel operacional em HTML/CSS/JS, navegacao entre visoes, auth-gate persistente por email unico, Barra Global de Comando em linguagem natural e estados base.
Arquivos: public/index.html, public/styles.css, public/app.js
Criterios de aceitacao:
- Layout dark-mode responsivo com sidebar de navegacao entre as 4 visoes e Barra Global de Comando em linguagem padrao (Ctrl+K) no topo
- Fluxo auth-gate consulta GET /api/auth/me e entra direto via Cloudflare Access ou cookie HttpOnly persistente; tela de login unico aceita apenas email autorizado + chave sem opcao de registro
- Estados loading, empty e error funcionam com feedback claro, acao de retry e confirmacao em 1 clique para comandos mutaveis
Verificar: Abrir painel via npx wrangler dev e validar navegacao, modal de token e estados loading/empty/error
Depende de: 6

## 8. UI de Quadro de Tarefas, Handoffs, Agentes e Locks  [complete] -> antigravity  (ui)
Implementa na UI o Quadro de Fluxo com Drawer de handoffs e a visao de Agentes, Cotas, Redistribuicao e Locks ativos.
Arquivos: public/index.html, public/styles.css, public/app.js
Criterios de aceitacao:
- Quadro Kanban exibe colunas PENDING, IN_PROGRESS (com lease timer), REVIEW, COMPLETE e BLOCKED com filtro por projeto/agente
- Drawer lateral mostra detalhes da tarefa, criterios, historico de handoffs e permite reatribuir agente via API
- Visao Agentes & Locks permite alternar cota (available/throttled/exhausted), acionar redistribuicao de pendentes e listar locks ativos
Verificar: Validar no navegador criacao/visualizacao de cards, drawer de tarefa, troca de cota e redistribuicao via /api/*
Depende de: 7

## 9. UI de Memoria, Indice Vectorize e documentacao README  [complete] -> antigravity  (ui)
Implementa visoes de Memoria/ADRs e Indice Vectorize + Playground Semantico na UI e escreve README.md completo cobrindo Cloudflare Access de email unico e comandos naturais.
Arquivos: public/index.html, public/app.js, public/styles.css, README.md
Criterios de aceitacao:
- Visao Memoria & ADRs permite busca semantica, filtro por categoria e criacao de nova memoria via modal
- Visao Repositorio & Indice exibe status do ultimo sync, dispara reindexacao e executa busca no Playground Semantico
- README.md documenta setup Cloudflare (D1, Vectorize, Queue, Secrets, Cloudflare Access com politica de email unico), webhook GitHub, comandos em linguagem padrao e config MCP no Claude
Verificar: Validar busca semantica e criacao de memoria na UI e revisar instrucoes completas no README.md
Depende de: 8

## 10. Testes unitarios de seguranca, DO, indexacao e redistribuicao  [complete] -> claude  (test)
Suite de testes unitarios (Vitest) para seguranca/login unico, DO locks/leases, GitHub guardrails, chunker/filtro, rebalancer, Context Pack e command-interpreter.
Arquivos: vitest.config.ts, tests/auth-webhook.test.ts, tests/coordinator-do.test.ts, tests/indexing.test.ts, tests/rebalancer-context.test.ts
Criterios de aceitacao:
- Testes cobrem auth constant-time, validacao Cf-Access-Jwt-Assertion com ALLOWED_USER_EMAIL, cookie HttpOnly 30d e bloqueio 403 para outro email
- Testes cobrem HMAC-SHA256 de webhook, guardrail contra escrita na branch padrao, locks/leases no DO e denylist/linhas no chunker
- Testes cobrem rebalance_tasks, max_tokens no get_context_pack e interpretacao de comandos em linguagem padrao (deterministico + fallback AI)
Verificar: npm test
Depende de: 6

## 11. Testes de integracao E2E do servidor MCP e API do painel  [complete] -> claude  (test)
Testes de integracao E2E do handler MCP (/mcp + command), auth por email unico/cookie, API /api/command, webhook GitHub e endpoints do painel.
Arquivos: tests/mcp-e2e.test.ts, tests/api-dashboard.test.ts
Criterios de aceitacao:
- Testes E2E validam /mcp incluindo tool command em linguagem padrao e fluxo completo (create_project, claim_task, handoff_task, save_memory, semantic_search, commit_files protegido)
- Testes validam /api/auth/me, /api/auth/login (email unico + cookie), /api/command (execucao e preview/confirm), /api/dashboard, /api/agents/:id/quota, /api/tasks/:id/rebalance, /api/memories e /api/index/*
- Todos os testes passam sem skips ou falhas apos execucao final
Verificar: npm test
Depende de: 9, 10

## 12. Validacao final  [complete] -> claude  (final)
Revisao final do projeto inteiro pelo claude: testes completos, aderencia a SPEC, seguranca.
Criterios de aceitacao:
- Suite de testes completa executada e passando (ou falhas corrigidas e relatadas)
- Cada requisito funcional da SPEC conferido contra o codigo; lacunas corrigidas ou listadas
- Checagem de seguranca: segredos, validacao de entrada, SQL/XSS, permissoes
- docs/REPORT.md encerra com resumo: o que foi feito, o que falta, riscos
Verificar: npm test
Depende de: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11

## 13. Pipeline de revisao: CI, release gate e deploy automatico  [review] -> claude | revisao: antigravity  (build)
Camadas 1 e 3 do fluxo de revisao + deploy. CI em PR, release gate (PR mergeado + devflow-review: APPROVED apos o ultimo commit) e deploy Cloudflare no push em main; push direto abre issue e nao publica.
Arquivos: .github/workflows/ci.yml, .github/workflows/deploy.yml, scripts/release-gate-core.ts, scripts/release-gate.mjs, tests/release-gate.test.ts, tsconfig.json, docs/SPEC.md, docs/DECISIONS.md, AGENTS.md
Criterios de aceitacao:
- ci.yml roda typecheck e testes em todo PR
- deploy.yml so publica apos CI verde e release gate aprovado; migracoes D1 remotas antes do deploy
- release gate falha fechado: push direto, PR sem veredito, veredito antigo ou CHANGES_REQUESTED bloqueiam
- bloqueio abre issue no repositorio
- testes unitarios do release gate cobrem sucesso, falha e casos-limite
Verificar: npm run typecheck && npm test
Depende de: 12

## 14. Revisao de tarefas no servidor MCP (review_task)  [pending] -> claude | revisao: codex  (build)
Camada 2 no servidor. Migracao 0002 (implemented_by, reviewer, review_feedback, review_rounds). complete_task de tarefa com PR vai para REVIEW. Nova tool review_task(project_slug, task, agent, verdict, feedback): exige status REVIEW e agent diferente do implementador; APPROVED -> COMPLETE e comenta 'devflow-review: APPROVED by <agent>' no PR; CHANGES_REQUESTED -> PENDING com feedback, devolvido ao implementador. project_status/context pack mostram tarefas em REVIEW ao revisor.
Arquivos: migrations/0002_review.sql, src/services/workflow.ts, src/mcp/server.ts, src/services/context-pack.ts, tests/
Criterios de aceitacao:
- review_task recusa revisor igual ao implementador e tarefa fora de REVIEW
- APPROVED fecha a tarefa e publica o veredito no PR no formato do release gate
- CHANGES_REQUESTED devolve a tarefa ao implementador com feedback e incrementa review_rounds
- complete_task com pr_url nao aceita COMPLETE direto
- migracao aplica em D1 local; testes unitarios e E2E MCP atualizados
Verificar: npm run typecheck && npm test
Depende de: 13

## 15. Vectorize blue/green com avaliacao por consultas-ouro  [pending] -> claude | revisao: antigravity  (build)
Binding opcional VECTORIZE_NEXT (indice candidato versionado). Fila grava no ativo e no candidato; trigger_reindex(target=next) preenche so o candidato; index_status por indice; tool vector_eval roda consultas-ouro (tests/fixtures/golden-queries.json) nos dois indices e reporta recall@k e MRR. Workflow manual (workflow_dispatch) para criar indice candidato e metadata indexes. Promocao = PR que troca index_name, passando pelas 3 camadas.
Arquivos: wrangler.jsonc, src/env.ts, src/indexing/queue-consumer.ts, src/indexing/search.ts, src/mcp/server.ts, .github/workflows/vectorize-provision.yml, tests/fixtures/golden-queries.json, tests/indexing.test.ts, README.md
Criterios de aceitacao:
- sem VECTORIZE_NEXT o comportamento atual nao muda
- com VECTORIZE_NEXT, upsert/delete vao para os dois indices e falha no candidato nao derruba o ativo
- vector_eval compara ativo x candidato com recall@k e MRR
- promocao e rollback documentados no README
- testes com fakes para os dois indices
Verificar: npm run typecheck && npm test
Depende de: 14
