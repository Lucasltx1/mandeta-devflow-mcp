# PLAN - mandeta-devflow-mcp

Gerado a partir de tasks.json. Para alterar, use update_task ou edite tasks.json.

## 1. Bootstrap Cloudflare Worker, Wrangler e schema D1  [pending] -> claude  (build)
Justificativa Claude: configuracao multi-binding Cloudflare Workers e schema relacional D1 com migracoes SQLite. Cria package.json, tsconfig.json, wrangler.jsonc e migrations/0001_init.sql.
Arquivos: package.json, tsconfig.json, wrangler.jsonc, migrations/0001_init.sql, .gitignore
Criterios de aceitacao:
- package.json com scripts dev, typegen, test e deploy configurados
- wrangler.jsonc valido com bindings DB, VECTORIZE, AI, INDEX_QUEUE, COORDINATOR_DO, ASSETS e observability.enabled=true e observability.traces.enabled=true
- migrations/0001_init.sql cria todas as tabelas e indices do Modelo de dados e aplica sem erros em D1 local
Verificar: npx wrangler d1 migrations apply mandeta-devflow-db --local && npx tsc --noEmit
Depende de: nada

## 2. Auth middleware, logger estruturado e Durable Object de coordenacao  [pending] -> claude  (build)
Justificativa Claude: seguranca (timing-safe auth) e concorrencia atomica com SQLite interno do Durable Object. Implementa validacao de env/auth e AgentCoordinatorDO.
Arquivos: src/auth.ts, src/env.ts, src/do/coordinator.ts, src/logger.ts
Criterios de aceitacao:
- Middleware rejeita requisicoes sem Authorization Bearer valido com 401 usando comparacao constant-time
- AgentCoordinatorDO garante claim_task atomico com lease_ttl_sec e libera leases expirados
- acquire_file_lock impede colisao entre agentes diferentes no mesmo path e respeita release/TTL
Verificar: npx tsc --noEmit
Depende de: 1

## 3. Cliente GitHub leitura/escrita protegida e webhook HMAC  [pending] -> claude  (build)
Justificativa Claude: integracao externa GitHub Git Data API, HMAC-SHA256 e guardrails de escrita protegida. Implementa cliente GitHub e handler de webhook.
Arquivos: src/github/client.ts, src/github/webhook.ts, src/github/types.ts
Criterios de aceitacao:
- Leitura funciona para getTree, getFile com slice de linhas, searchCode, recentCommits, listPullRequests e getPrDiff
- commitFiles e createBranch bloqueiam explicitamente qualquer escrita direta na GITHUB_DEFAULT_BRANCH
- POST /webhooks/github valida X-Hub-Signature-256 via HMAC-SHA256 e rejeita assinatura invalida com 401
Verificar: npx tsc --noEmit
Depende de: 2

## 4. Pipeline de chunking, embeddings Workers AI e fila Vectorize  [pending] -> claude  (build)
Justificativa Claude: pipeline assincrono em Cloudflare Queues, chunking com preservacao de linhas e filtro anti-vazamento de segredos. Implementa indexador e consumer de fila.
Arquivos: src/indexing/filter.ts, src/indexing/chunker.ts, src/indexing/queue-consumer.ts, src/indexing/search.ts
Criterios de aceitacao:
- Denylist bloqueia .env*, *.pem, *.key, secrets/, node_modules/, dist/ e binarios antes de gerar embeddings
- Chunker preserva path, start_line, end_line e blob_sha em cada chunk para repo-code
- Consumer da INDEX_QUEUE faz upsert no Vectorize via Workers AI (@cf/baai/bge-m3) e atualiza indexed_files e sync_runs no D1
Verificar: npx tsc --noEmit
Depende de: 3

## 5. Servicos de fluxo, handoff, memoria e redistribuicao de IAs  [pending] -> claude  (build)
Justificativa Claude: logica de negocio sutil de handoff, redistribuicao por capacidade/cota e montagem de Context Pack com orcamento de tokens. Implementa servicos de dominio.
Arquivos: src/services/workflow.ts, src/services/memory.ts, src/services/rebalancer.ts, src/services/context-pack.ts
Criterios de aceitacao:
- claim_task, heartbeat_task, handoff_task, complete_task e update_task atualizam D1/DO e validam dependencias entre tarefas
- save_memory persiste no D1 e vetoriza no Vectorize (agent-memory) e query_memory retorna resultados ordenados por relevancia
- set_agent_quota e rebalance_tasks redistribuem tarefas pendentes para agente apto; get_context_pack respeita max_tokens
Verificar: npx tsc --noEmit
Depende de: 4

## 6. Servidor MCP Streamable HTTP e API REST do painel  [pending] -> claude  (build)
Justificativa Claude: implementacao completa do servidor MCP Streamable HTTP e camada REST unificada no Worker principal. Conecta ferramentas e rotas HTTP.
Arquivos: src/mcp/server.ts, src/api/routes.ts, src/index.ts
Criterios de aceitacao:
- Endpoint /mcp registra e executa todas as ferramentas definidas na SPEC (fluxo, locks, rebalance, memoria, GitHub e Vectorize)
- Rotas /api/dashboard, /api/agents/:agentId/quota, /api/tasks/:taskId/rebalance, /api/memories e /api/index/* retornam JSON consistente e autenticado
- Worker principal integra fetch, queue consumer e export da classe AgentCoordinatorDO
Verificar: npx tsc --noEmit
Depende de: 5

## 7. Shell do painel web, design system e auth da UI  [pending] -> antigravity  (ui)
Cria shell visual do painel operacional em HTML/CSS/JS, sistema de estilos, navegacao entre visoes, auth via sessionStorage e estados base.
Arquivos: public/index.html, public/styles.css, public/app.js
Criterios de aceitacao:
- Layout dark-mode responsivo com sidebar de navegacao entre as 4 visoes (Quadro, Agentes, Memoria, Indice)
- Modal de autenticacao coleta MCP_AUTH_TOKEN apenas em sessionStorage e aplica header Bearer nas chamadas /api/*
- Estados loading, empty e error funcionam com feedback claro e acao de retry
Verificar: Abrir painel via npx wrangler dev e validar navegacao, modal de token e estados loading/empty/error
Depende de: 6

## 8. UI de Quadro de Tarefas, Handoffs, Agentes e Locks  [pending] -> antigravity  (ui)
Implementa na UI o Quadro de Fluxo com Drawer de handoffs e a visao de Agentes, Cotas, Redistribuicao e Locks ativos.
Arquivos: public/index.html, public/styles.css, public/app.js
Criterios de aceitacao:
- Quadro Kanban exibe colunas PENDING, IN_PROGRESS (com lease timer), REVIEW, COMPLETE e BLOCKED com filtro por projeto/agente
- Drawer lateral mostra detalhes da tarefa, criterios, historico de handoffs e permite reatribuir agente via API
- Visao Agentes & Locks permite alternar cota (available/throttled/exhausted), acionar redistribuicao de pendentes e listar locks ativos
Verificar: Validar no navegador criacao/visualizacao de cards, drawer de tarefa, troca de cota e redistribuicao via /api/*
Depende de: 7

## 9. UI de Memoria, Indice Vectorize e documentacao README  [pending] -> antigravity  (ui)
Implementa visoes de Memoria/ADRs e Indice Vectorize + Playground Semantico na UI e escreve README.md completo de configuracao e deploy.
Arquivos: public/index.html, public/app.js, public/styles.css, README.md
Criterios de aceitacao:
- Visao Memoria & ADRs permite busca semantica, filtro por categoria e criacao de nova memoria via modal
- Visao Repositorio & Indice exibe status do ultimo sync, dispara reindexacao e executa busca no Playground Semantico
- README.md documenta setup Cloudflare (D1, Vectorize, Queue, Secrets), webhook GitHub e configuracao do cliente MCP no Claude
Verificar: Validar busca semantica e criacao de memoria na UI e revisar instrucoes completas no README.md
Depende de: 8

## 10. Testes unitarios de seguranca, DO, indexacao e redistribuicao  [pending] -> claude  (test)
Suite de testes unitarios (Vitest) para seguranca, DO locks/leases, GitHub guardrails, chunker/filtro, rebalancer e Context Pack.
Arquivos: vitest.config.ts, tests/auth-webhook.test.ts, tests/coordinator-do.test.ts, tests/indexing.test.ts, tests/rebalancer-context.test.ts
Criterios de aceitacao:
- Testes cobrem auth constant-time, verificacao HMAC-SHA256 de webhook e guardrail contra escrita na branch padrao
- Testes cobrem locks/leases no DO, denylist de segredos no chunker e preservacao de numeros de linha
- Testes cobrem rebalance_tasks por cota/capacidade e limite max_tokens no get_context_pack
Verificar: npm test
Depende de: 6

## 11. Testes de integracao E2E do servidor MCP e API do painel  [pending] -> claude  (test)
Testes de integracao end-to-end do handler MCP (/mcp), webhook GitHub e API REST do painel com mocks dos servicos externos.
Arquivos: tests/mcp-e2e.test.ts, tests/api-dashboard.test.ts
Criterios de aceitacao:
- Testes end-to-end validam chamadas MCP (/mcp) de fluxo completo (create_project, claim_task, handoff_task, save_memory, semantic_search, commit_files protegido)
- Testes validam endpoints REST do painel (/api/dashboard, /api/agents/:id/quota, /api/tasks/:id/rebalance, /api/memories, /api/index/*) com bindings mockados
- Todos os testes passam sem skips ou falhas apos execucao final
Verificar: npm test
Depende de: 9, 10

## 12. Validacao final  [pending] -> claude  (final)
Revisao final do projeto inteiro pelo claude: testes completos, aderencia a SPEC, seguranca.
Criterios de aceitacao:
- Suite de testes completa executada e passando (ou falhas corrigidas e relatadas)
- Cada requisito funcional da SPEC conferido contra o codigo; lacunas corrigidas ou listadas
- Checagem de seguranca: segredos, validacao de entrada, SQL/XSS, permissoes
- docs/REPORT.md encerra com resumo: o que foi feito, o que falta, riscos
Verificar: npm test
Depende de: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11
