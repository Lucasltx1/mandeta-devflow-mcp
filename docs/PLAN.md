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

## 13. Pipeline de revisao: CI, release gate e deploy automatico  [complete] -> claude | revisao: claude  (build)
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

## 14. Revisao de tarefas no servidor MCP (review_task)  [complete] -> claude | revisao: claude  (build)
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

## 15. Vectorize blue/green com avaliacao por consultas-ouro  [complete] -> claude | revisao: claude  (build)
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

## 16. Pesquisa: agentes e ferramentas candidatos a clientes do /mcp  [complete] -> claude | revisao: codex  (build)
Nao so DeepSeek e Grok (decisao do operador): avaliar em fontes primarias (docs/repos oficiais) agentes e ferramentas que contribuam para o fluxo e conectem a um servidor MCP remoto Streamable HTTP com Bearer token. Candidatos da triagem preliminar (fontes secundarias, a confirmar): DeepSeek Harness/dsh (alpha), Grok Build (grok mcp add), Gemini CLI (httpUrl+headers), Qwen Code (httpUrl+headers), Kimi Code CLI (--transport http --header), OpenCode, Cline, Goose, Pi; Aider sem cliente MCP nativo confirmado. Criterios: suporte real a MCP remoto com header, custo, limites de contexto e cota, sinal de limite atingido, maturidade (versao estavel, licenca), papel sugerido (tarefa leve, revisao, pesquisa). Registrar em docs/DECISIONS.md quais entram, com qual agent_id, e o passo a passo de conexao no README. Sem codigo de aplicacao.
Arquivos: docs/DECISIONS.md, README.md
Criterios de aceitacao:
- cada cliente avaliado tem fonte primaria citada e data da consulta
- conclusao explicita por cliente: entra como probation, nao entra, ou bloqueado (e por que)
- README com o passo a passo de conexao dos clientes aprovados
- nenhuma chave ou token no repositorio
Verificar: revisao do documento por codex; links conferidos
Depende de: 15

## 17. Niveis de agente, peso de tarefa e split_task  [complete] -> claude | revisao: codex  (build)
Migracao 0004: agent_profiles.tier (heavy|light|probation), tasks.weight (heavy|light), tasks.parent_task_id. Defaults: claude/codex heavy, antigravity light, novos probation. claim_task, rebalance_tasks e handoff respeitam tier x weight. review_task so por heavy de outra familia. complete_task de probation sempre vai para REVIEW. Tool split_task (so heavy, ate 8 filhas, sem netas; mae BLOCKED ate filhas COMPLETE, depois PENDING para quem dividiu). Tool set_agent_tier.
Arquivos: migrations/0004_agent_layers.sql, src/services/rebalancer.ts, src/services/workflow.ts, src/services/review.ts, src/do/coordinator.ts, src/mcp/server.ts, tests/
Criterios de aceitacao:
- agente light/probation nao consegue claim de tarefa heavy; rebalance nunca move heavy para light
- review_task recusa revisor light/probation e revisor da mesma familia
- probation sem PR: complete_task vai para REVIEW
- split_task recusa nao-heavy, mais de 8 filhas e neta; mae volta a PENDING quando todas as filhas fecham
- migracao aplica em D1 local sem perder dados; tarefas antigas ficam weight=heavy
- testes de sucesso, falha e limites; E2E MCP atualizado
Verificar: npm run typecheck && npm test
Depende de: 15

## 18. Checkpoint no heartbeat e handoff reativo por lease expirado  [complete] -> claude | revisao: codex  (build)
heartbeat_task aceita checkpoint {step, files_touched[], decisions[], next_steps, branch?, head_sha?} (<= 8 KB), gravado em task_checkpoints (20 ultimas por tarefa). Lease expirado de tarefa IN_PROGRESS: devolve a tarefa, grava task_handoffs a partir do ultimo checkpoint (ou 'sem checkpoint'), marca o agente throttled e reatribui pelo roteamento da tarefa 17. claim_task/get_context_pack entregam o ultimo checkpoint e handoff ao novo agente.
Arquivos: migrations/0005_checkpoints.sql, src/do/coordinator.ts, src/services/workflow.ts, src/services/rebalancer.ts, src/services/context-pack.ts, src/mcp/server.ts, tests/
Criterios de aceitacao:
- checkpoint invalido ou acima de 8 KB e recusado sem renovar estado parcial
- so as 20 ultimas por tarefa ficam guardadas
- lease expirado gera exatamente um handoff (idempotente sob corrida) com o ultimo checkpoint
- sem agente compativel a tarefa fica PENDING sem dono e aparece em project_status
- novo agente recebe checkpoint + handoff no claim e no context pack
- testes com relogio controlado para expiracao
Verificar: npm run typecheck && npm test
Depende de: 17

## 19. Ciclo de vida das skills propostas por agentes  [complete] -> claude | revisao: codex  (build)
Migracao 0006 tabela skills. Tools propose_skill (validacao de formato, denylist, limite 20 KB, 5/dia por agente; cria branch+commit+PR, nunca main), review_skill (heavy, familia diferente do autor e dos revisores anteriores; 2 aprovacoes de familias distintas -> APPROVED + comentario no formato do release gate; reprovacao -> REJECTED), revoke_skill (qualquer agente, imediato, abre PR de remocao), list_skills/get_skill (so ACTIVE). Webhook push em main tocando skills/ ativa APPROVED cujo content_sha confere.
Arquivos: migrations/0006_skills.sql, src/services/skills.ts, src/github/webhook.ts, src/mcp/server.ts, skills/README.md, tests/
Criterios de aceitacao:
- propose_skill recusa nome invalido, arquivo > 20 KB, conteudo na denylist e a 6a proposta do dia
- review_skill recusa autor, mesma familia, revisor repetido e nao-heavy
- skill so vira ACTIVE apos merge em main com content_sha igual ao aprovado
- revoke_skill tira a skill de list_skills na hora, mesmo se o PR de remocao falhar (erro reportado)
- nenhuma escrita na branch padrao
- testes de sucesso, falha e limites com fakes do GitHub
Verificar: npm run typecheck && npm test
Depende de: 17

## 20. Metricas de confiabilidade por agente  [complete] -> claude | revisao: codex  (build)
Tool agent_stats: por agente, tarefas concluidas, aprovacao na 1a rodada, media de review_rounds, handoffs por lease expirado, skills revogadas, e elegibilidade a promocao (>= 10 revisadas e >= 80% na 1a rodada). Rebaixamento automatico para probation abaixo de 50% com 10+ revisadas. Promocao so via set_agent_tier.
Arquivos: src/services/stats.ts, src/services/rebalancer.ts, src/mcp/server.ts, tests/
Criterios de aceitacao:
- metricas batem com dados de fixture conhecidos
- rebaixamento ocorre exatamente no limite e nunca promove sozinho
- agente sem historico aparece com contagens zero, sem divisao por zero
- testes unitarios e E2E MCP
Verificar: npm run typecheck && npm test
Depende de: 18, 19

## 21. Validacao final v2  [complete] -> claude | revisao: codex  (test)
Rodar a suite completa, conferir cada requisito da secao v2 da SPEC, revisar seguranca (denylist de skills, escrita na branch padrao, identidade autodeclarada) e fechar docs/REPORT.md.
Arquivos: docs/REPORT.md
Criterios de aceitacao:
- typecheck e testes verdes
- cada requisito da secao v2 conferido com evidencia
- riscos residuais registrados no REPORT
Verificar: npm run typecheck && npm test
Depende de: 16, 20
