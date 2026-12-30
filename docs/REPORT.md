# REPORT

## Tarefa 1: Bootstrap Cloudflare Worker, Wrangler e schema D1 [COMPLETE] (claude, 2026-12-02T11:22:01)
Criados package.json (dev/typegen/typecheck/test/deploy/db:migrate), tsconfig.json estrito, wrangler.jsonc (DB, VECTORIZE, AI, INDEX_QUEUE producer+consumer, COORDINATOR_DO com new_sqlite_classes, ASSETS ./public com run_worker_first para /mcp,/api,/webhooks, observability+traces, nodejs_compat, compat 2026-11-29), migrations/0001_init.sql (7 tabelas + 10 indices, CHECKs de enum/json_valid, FKs cascade, timestamps epoch ms), .gitignore (.wrangler, .dev.vars, *.pem, *.key, secrets/). worker-configuration.d.ts gerado via wrangler types. Verify OK: migracao local aplicada (18 comandos) e tsc --noEmit exit 0; constraints testadas manualmente (status/quota/trigger invalidos, json invalido, seq_num duplicado, FK, cascade). Pendencias: database_id placeholder (rodar wrangler d1 create); criar Vectorize index 1024/cosine + metadata index scope e a queue; src/index.ts e public/ ainda nao existem (tarefas 6/7), entao wrangler dev/deploy so funcionam apos elas; npm audit: 7 high em deps de dev (sharp/undici/ws/zod via wrangler/miniflare), sem fix nao-breaking.

## Tarefa 2: Auth middleware, logger estruturado e Durable Object de coordenacao [PARTIAL] (claude, 2026-12-02T11:27:34)
Implementados src/env.ts, src/logger.ts, src/auth.ts, src/do/coordinator.ts. VERIFY NAO EXECUTADO: `npx tsc --noEmit` / `npm run typecheck` foram bloqueados pela permissao da sessao; so houve revisao manual dos tipos contra worker-configuration.d.ts (ja corrigi requireVar para aceitar Pick parcial). Proximo passo: rodar `npx tsc --noEmit` e marcar COMPLETE se passar.
- env.ts: AppEnv (vars como string, COORDINATOR_DO tipado, secrets opcionais), requireSecret (min 32 chars) e requireVar com fail-closed via ConfigError.
- logger.ts: logs JSON de uma linha com redacao recursiva de chaves sensiveis (authorization/cookie/token/secret/jwt/...), Headers e Error serializados, child().
- auth.ts: authenticate(request, env, "panel"|"mcp"). Panel: Access JWT RS256 via JWKS (cache 10min, refetch no kid desconhecido limitado a 1x/30s, timeout 5s; checa aud, iss, exp, nbf) travado em ALLOWED_USER_EMAIL (403 se outro email), senao cookie __Host-devflow_session HMAC-SHA256 de 30 dias (HttpOnly; Secure; SameSite=Lax). MCP: Bearer MCP_AUTH_TOKEN comparado em tempo constante (SHA-256 + timingSafeEqual), ou Access JWT (service token ou email permitido). O header Access e ignorado se CF_ACCESS_* nao estiver configurado (evita forja). verifyPanelLogin compara email e chave mestra em tempo constante e retorna 403 generico. Nao ha cadastro. Helpers buildSessionCookie/buildClearSessionCookie/authErrorResponse.
- coordinator.ts: AgentCoordinatorDO com claimTask/heartbeatTask/releaseTaskLease/releaseExpiredLeases sobre D1 usando UPDATE condicional ... RETURNING (atomico mesmo com awaits intercalados), lease_ttl_sec validado entre 30 e 86400 (padrao 900). Alarm devolve leases expirados para PENDING e limpa locks. file_locks no SQLite do DO: acquire/release com check-and-insert sincrono, conflito entre agentes no mesmo path ou em ancestral/descendente, renovacao pelo mesmo agente, TTL, release so pelo holder. Path normalizado (rejeita '..' e caracteres de controle). getCoordinator(env) devolve a instancia "global".
Riscos e pendencias: (1) qualquer Service Token autorizado pela politica do Access no mesmo AUD passa em /mcp; (2) nao ha rate limit no login (mitigado pela chave mestra de 32+ chars); (3) tests/ fica para a tarefa 10; (4) src/index.ts ainda precisa exportar AgentCoordinatorDO (tarefa 6).

## Tarefa 2: Auth middleware, logger estruturado e Durable Object de coordenacao [COMPLETE] (claude, 2026-12-02T11:40:59)
Retomada da implementacao PARTIAL anterior (src/env.ts, logger.ts, auth.ts, do/coordinator.ts) sem reescrever; reset via update_task aprovado pelo usuario so para destravar o status. Verify executado: npx tsc --noEmit exit 0. Revisao manual: auth fail-closed (ConfigError->500), Access JWT RS256/JWKS com aud/iss/exp/nbf e travado em ALLOWED_USER_EMAIL (403 para outro email), header Access ignorado sem CF_ACCESS_* configurado, cookie __Host- HMAC 30d HttpOnly/Secure/Lax, Bearer via SHA-256+timingSafeEqual, sem fluxo de cadastro. DO: claim/heartbeat/release via UPDATE condicional RETURNING em D1 (atomico), alarm devolve leases expirados a PENDING, file_locks com check-and-insert sincrono e conflito por path/ancestral/descendente. Logger redige chaves sensiveis. Para as proximas tarefas: (1) claimTask nao verifica assignee nem depends_on, a camada de servico (tarefa 5) deve validar; (2) POST /api/* com cookie SameSite=Lax: checar Origin na tarefa 6; (3) src/index.ts precisa exportar AgentCoordinatorDO (tarefa 6); (4) comportamento em runtime nao testado ainda: timingSafeEqual e DO exigem vitest-pool-workers (tarefa 10).

## Tarefa 3: Cliente GitHub leitura/escrita protegida e webhook HMAC [COMPLETE] (claude, 2026-12-02T11:46:01)
Criados src/github/types.ts (tipos, erros GitHubInputError/ProtectedBranchError/GitHubApiError/GitHubRateLimitError e contrato IndexJobMessage da INDEX_QUEUE), src/github/client.ts e src/github/webhook.ts. Leitura: getTree (filtro por path), getFile (slice 1-based, teto 2000 linhas, fallback blob >1MB, rejeita binario/diretorio), searchCode (remove qualificadores repo:/org:/user: e fixa repo:owner/name), recentCommits, listPullRequests, getPrDiff (truncado em 200KB). Escrita: createBranch, commitFiles (Git Data API: tree com base_tree, commit, PATCH ref force=false, expectedHeadSha opcional, limites de 100 arquivos/1MB/5MB), openPullRequest, commentPr. Guardrail: toda escrita recusa a branch padrao configurada (GITHUB_DEFAULT_BRANCH) E a default real do repo via API, case-insensitive. Rate limit vira GitHubRateLimitError com resetAt; retry 1x em 502/503/504 so para GET; token nunca aparece em erros. Webhook: HMAC-SHA256 constant-time via crypto.subtle.verify antes de parsear (401 se invalido/ausente), ping 200, so push na default do repo configurado, colapsa added/modified/removed (ultima acao vence), cria sync_runs(trigger=webhook) e envia lotes de 25 paths via sendBatch (502 + sync_run=error se a fila falhar), limite 10MB. Mudancas fora da lista: GITHUB_DEFAULT_BRANCH adicionado em wrangler.jsonc (vars, 'main') e em ConfigVarName de src/env.ts; tipos regenerados. Verify: npx tsc --noEmit exit 0. Smoke test (esbuild + Node, fetch/D1/fila mockados, fora do repo): 28/28 PASS. Pendencias: (1) push com >2048 commits vem truncado do GitHub, tarefa 4 pode reconciliar via compare/reindex full; (2) nao bloqueia escrita em .github/workflows (depende do escopo do token); (3) testes definitivos ficam para a tarefa 10; (4) rota /webhooks/github sera ligada no src/index.ts (tarefa 6).

## Tarefa 4: Pipeline de chunking, embeddings Workers AI e fila Vectorize [COMPLETE] (claude, 2026-12-02T11:50:34)
Criados src/indexing/filter.ts (denylist de path: .env*, *.pem, *.key e outras extensoes de chave/cert, secrets/, node_modules/, dist/, .git/, .wrangler/, binarios e lockfiles; limite de 512KB; checagem de conteudo: NUL=binario, UTF-8 estrito, padroes de credencial como PRIVATE KEY/AKIA/ghp_/github_pat_/xox/sk-), chunker.ts (Markdown por headings ignorando fences, codigo em janelas de 60 linhas com overlap de 10 e corte em linha vazia, limite de 2400 chars e 300 chunks/arquivo; cada chunk guarda path, blob_sha, start_line e end_line exatos), search.ts (embedTexts bge-m3 em lotes de 50 com validacao de 1024 dims, ids deterministicos c:<sha1(path)>:<i>, semanticSearch com filtro por scope e topK<=20, getIndexStatus) e queue-consumer.ts (handleIndexBatch: filtro->download->conteudo->chunk->embed->upsert, pula blob_sha igual (idempotente), apaga a cauda de vetores de arquivo que encolheu, remove vetores de arquivos deletados ou agora filtrados, atualiza indexed_files e sync_runs; retry com delay pelo resetAt do rate limit, marca sync_run=error e da ack na ultima tentativa; enqueueReindex full/incremental a partir da tree, sem deletes se a tree vier truncada). Mudancas fora da lista: GitHubClient.getRawFile (getFile reutiliza); wrangler.jsonc com max_batch_size 2 (limite de subrequests) e comandos de metadata index para scope/category/project_id. Verify: tsc --noEmit exit 0. Smoke test (esbuild+Node, D1 imitado via node:sqlite com a migracao real, AI/Vectorize/GitHub/fila mockados): 10/10 PASS. Pendencias: os metadata indexes do Vectorize precisam existir antes do primeiro upsert; o consumer exportado ainda precisa ser ligado em src/index.ts (tarefa 6).

## Tarefa 5: Servicos de fluxo, handoff, memoria e redistribuicao de IAs [COMPLETE] (claude, 2026-12-02T11:58:11)
Criados src/services/workflow.ts (createProject atomico em batch com validacao de dependencias: inexistente, auto-referencia e ciclo; projectStatus com contagem e tarefas prontas; claimTask com checagem de assignee (subagente 'claude:x' herda do pai) e dependencias antes do lease atomico no DO, inclusive claim da proxima tarefa pronta; heartbeat; handoffTask (so holder ou assignee, grava task_handoffs, reatribui e volta a PENDING); completeTask (COMPLETE/REVIEW/BLOCKED so pelo holder, valida pr_url, libera lease e locks); updateTask (edicao, reset, ciclo recusado, COMPLETE congelada); listHandoffs), memory.ts (save_memory em D1 + vetor m:<id> scope agent-memory, com rollback do row se a vetorizacao falhar; query_memory ordenada por score, filtros projeto/categoria/tags, sem query = recentes), rebalancer.ts (perfis default claude/codex/antigravity via INSERT OR IGNORE; planRebalance/pickTarget por capacidade=kind, menor carga e priority_order; so move PENDING/BLOCKED nao reivindicadas, com guarda otimista e handoff registrado; dry_run; rebalanceTask manual; setAgentQuota com rebalance opcional) e context-pack.ts (task + locks de outros + secoes da spec por heading + memorias + codigo semantico; orcamento por max_tokens e max_context_tokens do perfil, trunca ou omite secoes, degrada se o indice falhar). Fora da lista: command-interpreter.ts, exigido pelo 4o criterio e citado na descricao mas ausente de files (regras PT/EN + fallback llama-3.1-8b com temperature 0 e saida validada contra conjunto fechado de intents; reassign/rebalance retornam preview e exigem confirm=true; escrita GitHub nao acessivel por comando), errors.ts (ServiceError + validadores) e export de TaskRow em workflow. Verify: tsc --noEmit exit 0. Smoke test (D1 e SQLite do DO via node:sqlite com a migracao real, AgentCoordinatorDO real, AI/Vectorize com similaridade por bag-of-words): 14/14 PASS. Pendencias: com confirm=true o texto e reinterpretado; para intents vindos do fallback de IA o resultado pode divergir do preview (temperature 0 reduz, mas nao garante); workflow.ts tem 547 linhas, abaixo do teto de 800.

## Tarefa 6: Servidor MCP Streamable HTTP e API REST do painel [COMPLETE] (claude, 2026-12-02T12:02:55)
Criados src/mcp/server.ts (McpServer do @modelcontextprotocol/sdk 1.32.2 com WebStandardStreamableHTTPServerTransport stateless + JSON; 28 tools da SPEC, incluindo command, com annotations read/write; 4 prompts: resumo-projeto com status real, redistribuir-ia, handoff-subagente, buscar-contexto; erros conhecidos viram isError com codigo, desconhecidos ficam opacos e vao para o log), src/api/routes.ts (envelope {success,data,error}; /api/auth/me|login|logout, /api/dashboard, /api/command, /api/agents/:id/quota, /api/tasks/:id/rebalance, GET/POST /api/memories, /api/index/reindex|search|status; tudo autenticado exceto login/logout; CSRF: POST exige same-origin (Origin/Sec-Fetch-Site) e Content-Type JSON; corpo limitado a 1MB; 404/405 com Allow) e src/index.ts (roteia /mcp com auth Bearer/Access, /webhooks/github, /api/*, assets; queue consumer; export AgentCoordinatorDO; adaptador RPC coordinatorClient). Dependencias novas: @modelcontextprotocol/sdk + zod (protocolo MCP mantido pelos autores, em vez de JSON-RPC escrito a mao). Corrigido vitest 5 para ^4.1.12, exigido pelo peer de @cloudflare/vitest-pool-workers (erro meu na tarefa 1). Verify: tsc --noEmit exit 0. E2E real com wrangler dev local (config temporaria e segredos falsos no scratchpad, D1 local, DO real via RPC): 401 sem/errado bearer; initialize; tools/list 28; prompts/list 4; create_project, claim com dependencia pendente recusado, claim+lock+conflito de lock+complete liberando lock; command status e preview; login de outro email/chave errada 403; cookie __Host- HttpOnly Secure Lax 30d; cookie adulterado 401; dashboard; cross-origin 403; form-encoded 400; preview e confirm de rebalance; quota e rebalance manual; webhook com assinatura invalida 401; assets; 0 erros nao tratados no log. AI/Vectorize nao rodam localmente: semantic_search e save_memory so foram exercitados no smoke test com mocks. Pendencias: login sem rate limit (mitigado pela chave de 32+ chars; avaliar regra de Rate Limiting na Cloudflare); public/ vem da tarefa 7; npm test sem arquivos de teste ate a tarefa 10.

## Tarefa 7: Shell do painel web, design system e auth da UI [COMPLETE] (antigravity, 2026-12-02T12:06:43)
Implementados public/index.html, public/styles.css e public/app.js com: shell dark-mode responsivo e sidebar para as 4 visoes, fluxo auth-gate via GET /api/auth/me + tela de login unico sem cadastro (POST /api/auth/login com cookie HttpOnly persistente de 30 dias), Barra Global de Comando em linguagem padrao (Ctrl+K + POST /api/command com preview e confirmacao em 1 clique para mutacoes sensiveis), e estados loading/empty/error com retry. Verificado com node --check public/app.js e npx tsc --noEmit (exit 0).

## Tarefa 8: UI de Quadro de Tarefas, Handoffs, Agentes e Locks [COMPLETE] (antigravity, 2026-12-02T12:08:12)
Implementado em public/styles.css e public/app.js: Quadro Kanban com 5 colunas (PENDING, IN_PROGRESS com timer de lease em tempo real, REVIEW, COMPLETE, BLOCKED), filtro por agente, Drawer lateral com detalhes/criterios/arquivos/handoffs e reatribuicao via POST /api/tasks/:id/rebalance, além da visao Agentes & Locks com troca de cota (POST /api/agents/:id/quota), botao de redistribuicao global e tabela de locks ativos. Verificado com node --check public/app.js e npx tsc --noEmit (exit 0).

## Tarefa 9: UI de Memoria, Indice Vectorize e documentacao README [COMPLETE] (antigravity, 2026-12-02T12:11:44)
Implementado em public/styles.css, public/app.js e README.md: Visao Memoria & ADRs com busca semantica (GET /api/memories), filtro por categoria e modal de criacao (POST /api/memories); Visao Repositorio & Indice com metricas do ultimo sync_run, disparo de reindexacao incremental/completa (POST /api/index/reindex) e Playground Semantico (POST /api/index/search); e README.md completo com setup Cloudflare (D1, Vectorize + metadata indexes, Queue, Secrets), Cloudflare Access de email unico + cookie 30d, webhook GitHub, comandos em linguagem padrao e config MCP no Claude. Verificado com node --check public/app.js, npx tsc --noEmit (exit 0) e renderizacao ao vivo via npx wrangler dev --local no navegador (http://127.0.0.1:8787 retornando HTTP 200 sem erros de console).

## Tarefa 10: Testes unitarios de seguranca, DO, indexacao e redistribuicao [COMPLETE] (claude, 2026-12-02T12:28:14)
Verify: npm test = 4 arquivos, 141/141 passando, 0 erros nao tratados; tsc --noEmit exit 0. Suite roda no workerd real via @cloudflare/vitest-pool-workers (D1 com a migracao real, DO real), com AI/Vectorize/GitHub falsificados. Arquivos: auth-webhook.test.ts (59) e coordinator-do.test.ts (24) vieram de outra sessao que pegou a mesma tarefa; o usuario mandou eu assumir, e eu corrigi o teste de webhook fail-closed (assinava com chave HMAC vazia antes de chamar o handler) e passei os 4 testes de input invalido do DO para runInDurableObject (throw atravessando RPC e logado pelo workerd como uncaught e o pool contava como erro). Novos: indexing.test.ts (31: denylist, limite de tamanho, binario/segredo, linhas exatas e overlap do chunker, pipeline reindex->fila->D1/Vectorize, incremental/delete/shrink, retry da fila, semantic_search) e rebalancer-context.test.ts (27: claim/handoff, rebalance por capacidade + dry_run + alvo esgotado, memoria com rollback e ranking, max_tokens do context pack em 300/800/4000, regras PT/EN, validacao da saida da IA, preview/confirm e fallback AI), usando o DO real pelo adaptador coordinatorClient. Infra: vitest.config.ts (cloudflareTest + readD1Migrations + setupFiles); compatibilityDate de teste fixado em 2026-08-22 porque vitest-pool-workers 0.23.0 (ultima versao) traz workerd 2026-08-15, mais antigo que o compatibility_date 2026-11-29 do wrangler.jsonc (era a causa do travamento); tsconfig ganhou os tipos de @cloudflare/vitest-pool-workers; worker-configuration.d.ts regenerado (COORDINATOR_DO estava sem o tipo do DO); TEST_MIGRATIONS opcional no setup, que falha explicitamente se ausente. Sanidade por mutacao: com a denylist .env e o guardrail da branch padrao desligados, 8 testes falham; codigo restaurado e conferido com cmp. Sem medicao de cobertura (exigiria nova dependencia de coverage). Riscos: excecao de input do DO via RPC perde a classe CoordinatorInputError e aparece como uncaught nos logs (os services validam antes, entao so afeta chamada direta); os testes rodam numa compat date anterior a de producao.

## Tarefa 11: Testes de integracao E2E do servidor MCP e API do painel [COMPLETE] (claude, 2026-12-02T12:33:39)
Verify: npm test = 6 arquivos, 168/168, sem skips e com 0 erros nao tratados; tsc --noEmit exit 0. tests/mcp-e2e.test.ts (12) e tests/api-dashboard.test.ts (15) passam pelo fetch real exportado de src/index.ts (roteador, auth, transporte do MCP SDK, tools, services, D1 e DO reais); so AI, Vectorize e a API do GitHub sao falsos, e o GitHub falso registra as chamadas para provar que nenhuma escrita aconteceu. MCP: 401 com Bearer ausente ou errado; initialize; 28 tools; 4 prompts (resumo-projeto com dados reais); fluxo create->claim (dependencia recusada)->lock e conflito->context pack->handoff (libera locks)->claim pelo novo agente->complete; save_memory->semantic_search agent-memory->query_memory; create_branch/commit_files/open_pull_request na branch padrao recusados como forbidden sem nenhuma escrita; command le na hora, faz preview e aplica com confirm=true, salva ADR e responde unknown. Painel: login so do email permitido (403 para outro email ou chave), cookie __Host- HttpOnly Secure Lax de 30 dias, me, cookie adulterado 401, logout, CSRF (Origin, Sec-Fetch-Site, Content-Type), 404/405 com Allow, assets, command preview/confirm, dashboard agregado, quota com rebalance, rebalance de tarefa unica (409 para alvo esgotado), memories GET/POST com filtros e busca, index status/search/reindex (.env fora do plano), webhook pelo roteador. Refatoracao: o harness de fakes foi movido para tests/fakes.ts e reaproveitado pelo rebalancer-context.test.ts; testSecrets adicionado em helpers.ts. Observacao: POST /api/agents/:id/quota cria perfil para qualquer id valido (por desenho, para subagentes); um id digitado errado no painel vira perfil novo sem capacidades.

## Tarefa 12: Validacao final [COMPLETE] (claude, 2026-12-02T13:18:13)
Validacao final + provisionamento em producao.

FEITO (verificado):
- Suite: 181 testes passando (7 arquivos + auth-github), tsc --noEmit limpo, 0 unhandled errors.
- Producao: https://mandeta-devflow-mcp.mandetalucas.workers.dev (D1 mandeta-devflow-db, Vectorize 1024/cosine com indices scope/category/project_id, Workers AI, Queue, DO, assets com CSP).
- /mcp: 28 tools, Bearer MCP_AUTH_TOKEN; Claude Code MCP devflow-cloud conectado.
- Webhook GitHub ativo (ping 200, push 202 -> sync incremental). Reindex full: 48 arquivos, 329 chunks; semantic_search devolve resultados relevantes.
- Login do painel com GitHub OAuth (decisao do usuario, altera contrato de auth da SPEC): so o user id 183038437; state em cookie __Host- comparado em tempo constante; token GitHub descartado; mesma sessao 30 dias. Chave mestra mantida como acesso de emergencia recolhido. Login real confirmado em log (github_login.ok).
- Bug de producao corrigido: GitHubClient "Illegal invocation" (fetch global guardado como metodo) + teste de regressao.
- Repo privado Lucasltx1/mandeta-devflow-mcp, commits ate d8d6082.

RISCOS / PENDENTES:
- GITHUB_TOKEN e o token OAuth amplo do gh (repo em todas as contas); trocar por fine-grained PAT so deste repo.
- Valores de client secret OAuth vazaram no chat (d950f..., efdf5e...); revogar no GitHub se ainda existirem.
- Testes rodam com compat date 2026-08-22 (limite do workerd do vitest-pool), producao usa 2026-11-29.
- Sem rate limit no login por chave mestra.
- ALLOWED_USER_EMAIL commitado no wrangler.jsonc (repo privado).
- Erros de input em RPC do DO aparecem como uncaught nos logs; quota para agent id desconhecido cria perfil.
- Cobertura nao medida; npm audit: 7 high em devDependencies.
- Supabase nao e usado pela stack.

## Tarefa 13: Pipeline de revisao: CI, release gate e deploy automatico [COMPLETE] (claude, 2026-12-03T09:22:31)
Branch chore/review-pipeline (nao commitado, aguardando autorizacao do operador).
FEITO: .github/workflows/ci.yml (typecheck+testes em PR, reutilizavel); .github/workflows/deploy.yml (push main -> CI + release gate -> d1 migrations --remote -> wrangler deploy; gate reprovado abre issue e nao publica; concurrency sem cancelamento); scripts/release-gate-core.ts (logica pura, falha fechada) + scripts/release-gate.mjs (I/O GitHub, paginacao de comentarios, nao imprime token); tests/release-gate.test.ts (9 casos); tsconfig inclui scripts/; SPEC secao "Fluxo de revisão e entrega"; DECISIONS 2026-12-03; AGENTS.md passos 3a/3b; tarefas 14 e 15 criadas.
VERIFICADO: npm run typecheck ok; npm test 159/159; gate rodado localmente contra a API real: commits 3aa4443 e 0706588 -> BLOCKED (PR #1 sem veredito), como esperado.
NAO VERIFICADO: execucao real no GitHub Actions (npm ci em node 24, gh issue create) — so apos push.
PENDENTE DO OPERADOR: secrets CLOUDFLARE_API_TOKEN e CLOUDFLARE_ACCOUNT_ID no repo.
LIMITES: sem branch protection, push direto nao e impedido, so nao chega a producao; veredito nao prova identidade do revisor (mesma conta GitHub) — tratado na tarefa 14.

## Tarefa 13: Pipeline de revisao: CI, release gate e deploy automatico [APPROVED] (claude, 2026-12-03T09:36:44)
Autorrevisao (excecao do operador 2026-12-03). Criterios: (1) ci.yml typecheck+testes em PR — ok, 3 runs verdes no PR #2; (2) deploy so apos CI + gate, migracoes antes do deploy — ok (needs [ci, release-gate]); (3) gate falha fechado — ok, 9 testes + execucao real contra API (PR #1 -> BLOCKED); (4) bloqueio abre issue — ok (step if: failure()), nao exercitado em Actions ainda; (5) testes cobrem sucesso/falha/limites — ok. Corrigido na revisao: README sem o fluxo e com permissoes do token insuficientes (faltavam Queues/DO via modelo Edit Cloudflare Workers + D1 + Queues); excecao registrada em DECISIONS. Verify: tsc ok, 159/159. Risco residual: gate e alerta so rodam de verdade no primeiro push em main.

## Tarefa 14: Revisao de tarefas no servidor MCP (review_task) [COMPLETE] (claude, 2026-12-03T09:47:59)
PR #3 (feat/review-task, head 8c0d5b6, empilhado sobre PR #2 / 2f2a6e4). migrations/0002_review.sql (implemented_by, reviewer, review_feedback, review_rounds); complete_task registra implementador e recusa COMPLETE com PR; src/services/review.ts + tool review_task (REVIEW obrigatorio, revisor fora da familia do implementador, revisor designado via update_task reviewer, update condicional contra corrida, head sha lido de pulls/{n} antes de mudar estado, comentario `devflow-review: <VEREDITO> <sha> by <agent>`, falha no comentario -> commentError); project_status.reviews; context pack com PR/implementador/revisor/feedback; GitHubClient.getPullRequestHead. Verify: tsc ok, npm test 182/182 (17 novos + E2E MCP + contrato com parseVerdict do gate), migracao local ok, CI do PR verde.

## Tarefa 14: Revisao de tarefas no servidor MCP (review_task) [APPROVED] (claude, 2026-12-03T09:48:19)
Autorrevisao (excecao do operador 2026-12-03), PR #3 head 8c0d5b6. Criterios: (1) review_task recusa implementador (inclui subagentes claude:* / claude.*) e tarefa fora de REVIEW — testado; (2) APPROVED fecha e publica veredito no formato SHA-bound do gate — testado, incl. contrato com parseVerdict de scripts/release-gate-core; (3) CHANGES_REQUESTED devolve ao implementador com feedback e review_rounds+1 — testado em 2 rodadas; (4) complete_task com pr_url (novo ou armazenado) recusa COMPLETE — testado; (5) migracao 0002 aplica local; unitarios + E2E MCP atualizados; CI verde. Conferido: rebalancer nao toca REVIEW; feedback nao altera a 1a linha do comentario. Observacoes nao bloqueantes: aprovar PR fechado sem merge e permitido (inofensivo: gate exige merge); tarefas em REVIEW antes da migracao usam assignee como implementador.

## Tarefa 15: Vectorize blue/green com avaliacao por consultas-ouro [COMPLETE] (claude, 2026-12-03T09:57:43)
PR #4 (feat/vectorize-blue-green, head a98f89d, empilhado sobre #3). targets.ts (ativo/candidato, allowlist de modelos, tabelas fixas); migracao 0003 indexed_files_next; fila grava em todos os indices com modelo/tabela proprios, falha no candidato isolada, jobs target=next com retry; trigger_reindex(target=next) + backfill paginado de memorias; save_memory espelha; semantic_search(target); index_status.candidate; vector_eval (recall@k, MRR, delta) com tests/fixtures/golden-queries.json; workflow manual vectorize-provision.yml; README promocao/rollback; SPEC atualizada. Verify: tsc ok, npm test 193/193, migracao local ok, CI verde.

## Tarefa 15: Vectorize blue/green com avaliacao por consultas-ouro [APPROVED] (claude, 2026-12-03T09:59:17)
Autorrevisao (excecao do operador 2026-12-03), PR #4 head 1f9a80a. Criterios: (1) sem VECTORIZE_NEXT nada muda — testado (candidate null, sem escrita, target=next recusado); (2) com candidato, upsert/delete nos dois e falha no candidato nao derruba o ativo — testado; corrigido na revisao: leitura da tabela de controle do candidato estava fora do isolamento (commit 1f9a80a); (3) vector_eval ativo x candidato com recall@k, MRR e delta — testado; (4) promocao e rollback no README (inclui migracao de troca das tabelas e backfill de memorias) ; (5) testes com fakes para os dois indices (11 novos). tsc ok, 193/193, CI verde. Nao bloqueante: promocao/rollback sao manuais por desenho; vector_eval limitado a 50 consultas.

## Tarefa 16: Pesquisa: agentes e ferramentas candidatos a clientes do /mcp [COMPLETE] (claude, 2026-12-03T10:38:53)
PR #5 (feat/agent-layers, commit 09604ee). DECISIONS.md: tabela com 10 clientes avaliados em fonte primaria (consulta 2026-12-03). Entram como probation: grok (Grok Build), deepseek (DSH + dsh-mcp-client, developer preview), qwen (Qwen Code, token fica no config do usuario), kimi (Kimi Code CLI). Nao entram: Gemini CLI (substituido pelo Antigravity CLI no tier gratuito), OpenCode e Cline (harness multimodelo; usar com agent_id do modelo). Bloqueados sem fonte primaria: Goose (doc 404), Pi, Aider. Nenhuma doc define sinal de limite de tokens -> confirma gatilho por lease expirado (tarefa 18). README: passo a passo dos 4 aprovados com token via DEVFLOW_MCP_TOKEN. Scan do diff sem tokens. Nao testado contra o /mcp de producao. Aguardando revisao do codex.

## Tarefa 17: Niveis de agente, peso de tarefa e split_task [COMPLETE] (claude, 2026-12-03T10:49:15)
PR #7 (feat/agent-tiers, 52e39b4), CI verde. Migracao 0004 (tier, weight, parent_task_id); src/services/tiers.ts (familia, canTake, assertCanTake/assertHeavy); claim (explicito e auto), handoff e rebalance respeitam tier x weight; review_task so heavy de outra familia; probation COMPLETE -> REVIEW; split_task (src/services/split.ts: heavy, 1-8 filhas light, sem netas, mae BLOCKED -> PENDING para quem dividiu quando filhas COMPLETE via complete ou review APPROVED); set_agent_tier; weight em create_project/update_task; SPEC atualizada. Verify: tsc ok, npm test 213/213 (12 novos + 1 E2E; 2 testes antigos ajustados a regra nova mantendo a intencao), migracao local ok, migracao sobre dados pre-v2 conferida com node:sqlite. Limites: reset de mae com filhas volta antes das filhas; mudar weight nao expulsa quem esta com a tarefa.

## Tarefa 16: Pesquisa: agentes e ferramentas candidatos a clientes do /mcp [APPROVED] (codex, 2026-12-03T10:50:50)
Autorrevisao (excecao do operador 2026-12-03, codex sem cota), revisao em contexto separado. PR #5 head f768f39. Criterios 1-4 ok; 9 links HTTP 200; sem tokens. Nao bloqueante: conferir envelope Kimi e YAML DeepSeek no primeiro uso. Veredito publicado no PR #5.

## Tarefa 17: Niveis de agente, peso de tarefa e split_task [APPROVED] (codex, 2026-12-03T10:53:30)
Autorrevisao (excecao do operador 2026-12-03, codex sem cota), revisor em contexto separado: APPROVED sem CRITICAL/HIGH. PR #7 head 01f1bc2, CI verde, 213/213. Corrigido na revisao: reset de mae com subtarefas abertas recusado. Migracao 0004 sobre dados pre-v2 conferida com node:sqlite. Nao bloqueantes: filhas sem assignee nao entram no auto-claim; lease liberado antes do batch do split; veredito e retomada da mae nao atomicos; tier/weight sao convencao (identidade autodeclarada).

## Tarefa 18: Checkpoint no heartbeat e handoff reativo por lease expirado [COMPLETE] (claude, 2026-12-03T13:42:50)
PR #8 (feat/checkpoints). Migracao 0005 (task_checkpoints; task_handoffs.kind + expired_lease_at com indice unico). heartbeat_task com checkpoint validado antes (chaves, limites, 8 KB) e gravado so se renovar; 20 ultimos por tarefa. lease-recovery.ts: lease expirado -> PENDING, 1 handoff lease_expired do ultimo checkpoint (ou 'sem checkpoint'), familia do holder throttled (exhausted mantido), reatribuicao por tier/weight/capacidade ou sem dono (aparece em project_status.next). Varredura no alarme do DO e antes de todo claim. claim_task devolve checkpoint+handoff; context pack mostra os dois. Verify: tsc ok, npm test 231/231 x3 (18 novos, relogio controlado, corrida concorrente), migracao local ok, 0005 sobre dados existentes conferida com node:sqlite. Limite: throttle por familia ate o operador voltar a available.

## Tarefa 19: Ciclo de vida das skills propostas por agentes [COMPLETE] (claude, 2026-12-03T13:52:01)
PR #9 (feat/skills). Migracao 0006 (skills; indices unicos parciais: 1 proposta em andamento e 1 ACTIVE por nome; (name,version) unico). skill-format.ts: nome, frontmatter, 20 KB, denylist. skills.ts: propose (5/familia/24h, branch+commit+PR, nunca main; falha GitHub -> REJECTED), review (heavy, familia != autor e revisores; 2 aprovacoes -> APPROVED + comentario devflow-review no head; negativa -> REJECTED), revoke (qualquer agente, imediato; PR de remocao se ACTIVE, erro reportado), list/get so ACTIVE, ativacao no webhook push em main so com sha256 igual ao aprovado. Verify: tsc ok; npm test 231/231 (16 novos em skills.test.ts + 2 no webhook); migracao local ok; 0006 conferida com node:sqlite. Limites no PR.

## Tarefa 18: Checkpoint no heartbeat e handoff reativo por lease expirado [APPROVED] (codex, 2026-12-03T14:24:02)
Aprovado pelo operador no PR #8 (head f60cb1b, devflow-review APPROVED by operator), mergeado e em producao (deploy 20025b5, migracao 0005). Revisao previa em contexto separado (2 rodadas): 2 MEDIUM corrigidos (claim nao toma lease expirado em silencio; alarme sempre se reagenda). Limites aceitos: checkpoint apos expiracao se perde; varredura global antes de cada claim; throttle por familia.

## Tarefa 19: Ciclo de vida das skills propostas por agentes [APPROVED] (codex, 2026-12-03T14:24:02)
Aprovado pelo operador no PR #9 (head 110bf26, devflow-review APPROVED by operator), mergeado e em producao (deploy 03f4ce8 apos rerun; migracao 0006). Revisao previa em contexto separado (3 rodadas): HIGH corrigido (aprovacao presa ao head verificado: PR aberto, so SKILL.md adicionado/alterado, sha256 igual), MEDIUMs corrigidos (reconciliacao de ativacao, limite diario atomico, renomeacao recusada, indexacao antes das checagens, filtro de invisiveis com tags e emoji). Issue #10 (deploy bloqueado por merge sem aprovacao) fechada.

## Tarefa 20: Metricas de confiabilidade por agente [COMPLETE] (claude, 2026-12-03T14:31:59)
PR #11 (feat/agent-stats). Migracoes 0007 (tasks.reviewed_at, gravado em todo veredito de review_task; historico so com review_rounds>0 ou COMPLETE com PR) e 0008 (agent_profiles.tier_set_at). stats.ts + tool agent_stats por familia: concluidas, revisadas, 1a rodada, media de rounds, handoffs lease_expired, skills revogadas (exceto supersede). Rebaixamento automatico apos cada veredito (<50% com 10+ revisadas desde a ultima mudanca de nivel); promocao so sinalizada (>=10, >=80%, nao heavy). Verify: tsc ok; npm test 274/274 x2; 0007/0008 aplicadas local; 2 testes de mutacao (gancho e janela). Revisor em contexto separado: APPROVE; MEDIUM 1 corrigido (promocao manual nao e desfeita); MEDIUM 2 (heavy pode ser rebaixado) segue a SPEC, decisao do operador.

## Tarefa 20: Metricas de confiabilidade por agente [APPROVED] (codex, 2026-12-03T14:47:22)
Aprovado pelo operador (comentarios publicados pelo claude a pedido dele) nos PRs #11 (d3b05cb), #13 (f42592e, janela desde tier_set_at) e #15 (f182e10, heavy so sinalizado - decisao b). Em producao: deploy 5a4a419, migracoes 0007 e 0008. Issues #12, #14 e #16 fechadas.

## Tarefa 21: Validacao final v2 [COMPLETE] (claude, 2026-12-03T14:50:25)
Validacao final v2 (tarefas 16-20). Producao: deploy 5a4a419 (run 47164939305, release gate OK, migracoes 0005-0008 aplicadas, versao fafb11d3).

FEITO (verificado):
- npm run typecheck limpo; npm test 275/275 (11 arquivos), rodada verbose em 2026-12-03.
- Niveis e roteamento: agent-layers.test.ts (familia, tier x weight, claim/handoff/rebalance nunca entregam heavy a light/probation, probation sempre vai a REVIEW, split_task com limite 8, sem netas, mae volta a PENDING), review.test.ts (revisor light recusado mesmo designado), E2E set_agent_tier + split_task.
- Checkpoint e handoff reativo: checkpoints.test.ts (validacao 8 KB, so grava se renovar, 20 ultimos, handoff do ultimo checkpoint, throttle sem rebaixar exhausted, 1 handoff sob corrida, PENDING sem dono em project_status, claim e context pack devolvem checkpoint+handoff); coordinator-do.test.ts (takeover so depois do handoff, alarme se reagenda apos falha).
- Skills: skills.test.ts (formato, invisiveis/tags, emoji, denylist NFKC, 5/familia/24h sob concorrencia, falha GitHub nao gasta cota, versao maior, revisor heavy de familia distinta, aprovacao presa ao head verificado: arquivo extra, outro conteudo, PR fechado, rename, remocao; ativacao so com sha aprovado em main, reconciliacao, supersede, delete, revogacao imediata); auth-webhook.test.ts (ativacao no push, indexacao antes, falha de leitura nao ativa).
- Metricas: stats.test.ts (fixture conhecida, sem historico = zeros/null, limites 4/9, 5/10 e 4/10, janela desde tier_set_at, heavy so sinalizado, nunca promove); E2E agent_stats.
- Mutacoes conferidas: gancho de rebaixamento, janela tier_set_at, excecao heavy, alarme (testes falham sem o codigo).
- Revisao de seguranca em contexto separado (2026-12-03): SQL so com bind e fragmentos constantes; logs sem conteudo/segredos; guard da branch padrao por nome (configurada + real) cobre refs/heads/, maiusculas, barra final; commit_files com force=false; nenhuma tool de merge.

RISCOS ABERTOS (anteriores a v2, decisao do operador):
- comment_pr publica texto livre com o token do Worker; o release gate aceita comentario de OWNER/COLLABORATOR. Se o GITHUB_TOKEN do Worker e do dono (REPORT da tarefa 12), qualquer cliente do /mcp forja devflow-review: APPROVED e pula a revisao. Hipotese sobre o token, nao verificada (segredo). Correcao sugerida: comment_pr recusa corpo cuja 1a linha comece com devflow-review.
- commit_files/open_pull_request aceitam .github/; workflow alterado num PR da mesma repo roda com os segredos do repo (sem environment). O token local do gh tem escopo workflow; o do Worker nao foi verificado. Correcao sugerida: recusar .github/ em commit_files e exigir aprovacao para workflows de PR.

RISCOS RESIDUAIS (aceitos, convencao e nao fronteira):
- Identidade autodeclarada: set_agent_tier/set_agent_quota abertos a qualquer portador do token; quem se promove se autorrevisa; revisao cruzada, niveis e metricas sao convencao. Rebaixamento automatico de familia light/probation pode ser provocado por quem mente a identidade (heavy so sinalizado).
- Denylist de skill e filtro heuristico: passam ZWJ/VS16 inseridos em palavras, push com +main, HEAD:refs/heads/main, outro remote, --force em outra linha, HUSKY=0, commit -n, homoglifos cirilicos, segredos sem prefixo, set agent tier com espaco/maiusculas. Controle real: 2 revisoes heavy de familias distintas + merge do operador.
- Cota de propostas por familia autodeclarada (nomes novos contornam); propose_skill nao exige tier.
- agent="system" e aceito: revoga como system e some de skillsRevoked.
- open_pull_request aceita base arbitraria; commit_files escreve em branches de outros agentes (efeito: skill presa em APPROVED).
- sha da skill em main usa TextDecoder sem fatal/ignoreBOM (BOM ou bytes invalidos casam); servido e sempre o conteudo do D1.
- Skill mergeada sem 2 aprovacoes fica em main sem ACTIVE (a verdade e a linha no D1).
- Checkpoint enviado apos o lease expirar se perde; varredura global antes de cada claim; t

## Tarefa 21: Validacao final v2 [APPROVED] (codex, 2026-12-03T14:55:13)
Aprovado pelo operador (comentario publicado pelo claude a pedido dele) no PR #18 (head a40cea9); deploy 8690164 com release gate OK. Issues #17 e #19 fechadas. Pendentes registrados no REPORT: comment_pr pode forjar veredito e commit_files aceita .github/ (aguardam decisao do operador).

## Pos-validacao: correcao dos 2 riscos abertos (claude, 2026-12-03)
Aprovado pelo operador. comment_pr recusa qualquer texto com devflow-review: (NFKC, sem caracteres de formato \p{Cf}); vereditos so por review_task/review_skill, e a falha do comentario devolve a linha para o operador publicar. commit_files recusa caminhos em .github/ (case-insensitive). Verify: tsc ok; npm test 277/277 x2; mutacao: sem os guards os 2 testes E2E novos falham. Pendente do operador: exigir aprovacao para workflows de PR em Settings > Actions e mover segredos para environment protegido.

## Piloto cloud-agents-nemotron-pilot: Validacao final (tarefa 4) (claude, 2026-12-10)
Projeto devflow-cloud `cloud-agents-nemotron-pilot` (id 8). Objetivo: colocar um agente em nuvem (Hermes Agent + NVIDIA Nemotron Ultra via NIM) na rotacao do DevFlow Cloud, pelo MCP remoto e com credencial propria.

Testes (local, main em 1554b9f, mais a branch deste relatorio):
- raiz: `tsc --noEmit` ok; vitest 478/478;
- `cloud-agents/hermes`: `tsc` ok; vitest 69/69;
- `extensao-mcp`: 155/155;
- `scripts/verify_nemotron_mcp.py`: `py_compile` ok.

Em `main`, o workflow Deploy (que reusa o CI) passou nos commits mergeados do piloto.

Fluxo validado:
- claim, verify, PR, revisao de outra familia e merge, nas tarefas 1 (PR #84, revisada por claude), 2 (PRs #85 e #86, revisadas por codex) e 3 (PRs #91 e #92, revisadas por codex);
- a tarefa 5 nao teve PR nem revisao. Ela e a evidencia do claim feito pelo proprio agente em nuvem: `hermes-agent-run.yml`, run 48567250289, no commit 9b3b98e, saida `CLAIMED 5`;
- `project_status` mostrou a tarefa 5 IN_PROGRESS com `claimedBy=hermes`. O claim usou a credencial `hermes` de `MCP_AGENT_TOKENS`, e nao o token de operador.

Estado das tarefas:
- 1 (codex, PR #84): COMPLETE. Revisada por claude. As evidencias ao vivo vieram do run do Hermes. O verify do script nao foi rodado ao vivo pelo revisor, porque o revisor nao manipula chaves.
- 2 (claude, PRs #85 e #86): COMPLETE. Revisada por codex em 3 rodadas.
  - Criterio "Worker + Sandbox Container sobe em nuvem": NAO atendido. A conta nao tem o plano Workers Paid, exigido por Containers; o deploy-hermes.yml falhou em /containers/me.
  - Mitigacao aprovada pelo operador: o runner do GitHub Actions (PRs #88, #89 e #90) cumpre o criterio "autentica e executa claim_task".
- 3 (antigravity, reatribuida a claude; PRs #91 e #92): COMPLETE.
  - O codex registrou APPROVED no PR #92 (head ecc512b), conteudo identico ao 8cf8387 que ele ja tinha conferido.
  - O veredito foi gravado depois do merge do #92, mas no head que foi mergeado.
- 5 (smoke do Hermes): COMPLETE.
  - O criterio dos logs `outbound.*` nao se aplica, porque o runner nao tem proxy de saida.
  - Hermes nao pode concluir tarefas: depois do claim, a tarefa foi reatribuida a claude.

Riscos e pendencias:
1. No runner, o token `hermes` e a chave NIM ficam dentro do container, e a lista de tools e so uma trava do cliente. O servidor aceita outras escritas de agente vindas desse token, como `complete_task` e `save_memory` (ver docs/CLOUD_AGENTS_RUNBOOK.md, secao 1). O caminho Worker com proxy fecha isso, mas depende do Workers Paid.
2. `cloud-agents/hermes/run-hermes.sh` (caminho Cloudflare) ainda executa o Hermes como root. Ele deve falhar como no segundo run do Actions ("Refusing to run the Hermes gateway as root"). Nao testavel sem Workers Paid.
3. PRs #84, #85 e #91 foram mergeados antes da revisao. O #91 deixou na main, ate o #92, um comando que colocava o bearer na linha de comando. Licao registrada em memoria (pitfall 13): fazer merge so depois do `review_task`, no head revisado.
4. Incidente de credencial do antigravity: o cliente do antigravity usava o mesmo bearer do operador (`MCP_AUTH_TOKEN`). Isso teve dois efeitos diferentes, conforme o estado do `MCP_AGENT_TOKENS`:
   - **Antes de o antigravity entrar em `MCP_AGENT_TOKENS`:** o servidor tratava as chamadas do antigravity como do operador, e o antigravity tinha poderes de operador.
   - **Com a mesma credencial gravada em `MCP_AGENT_TOKENS`:** `loadBearerSecrets` recusa bearers repetidos antes de atribuir privilegios (`src/auth.ts`). Toda autenticacao por bearer, inclusive a do operador, respondeu 500 `auth_not_configured`; nesse estado ninguem ganhou privilegio.
   - **Correcao feita:** o antigravity recebeu um token de agente novo e distinto, e o `MCP_AGENT_TOKENS` foi regravado. A autenticacao voltou ao normal.
   - **Nao resolvido:** trocar o token de agente nao desfaz a exposicao do bearer de operador. Ele ficou na config do antigravity e continua no backup `.bak-*` dessa config. O bearer de operador **nao foi rotacionado**; a rotacao do `MCP_AUTH_TOKEN` esta pendente com o operador, e e recomendada.
   - Pendencias do operador:
     - rotacionar `MCP_AUTH_TOKEN` e atualizar os clientes que o usam;
     - apagar o backup `.bak-*`;
     - atualizar o arquivo local de credenciais, que esta desatualizado.
5. Ressalvas nao bloqueantes da tarefa 1 (scripts/verify_nemotron_mcp.py):
   - URL fixa no codigo;
   - fallback para `MCP_AUTH_TOKEN`;
   - nao trata resposta SSE;
   - testes simulados nao versionados.
6. O lease padrao de 900 s expirou durante uma revinculacao, e o sistema devolveu a tarefa 3 ao antigravity por handoff automatico (pitfall 13).

Conclusao: o piloto validou o fluxo multiagente com um agente em nuvem de credencial propria, no caminho GitHub Actions. O caminho Cloudflare Container esta implementado e revisado, mas nao foi publicado. Promover o `hermes` exige a decisao de produto e os criterios do runbook (secao 3).

## Projeto mandeta-devflow-v3: Validacao final (tarefa 8) (claude, 2026-12-17)

Escopo: tarefas 1 a 7 do projeto devflow-cloud `mandeta-devflow-v3`, todas COMPLETE e mergeadas na main:
- #165 pesquisa;
- #166 ADRs e arquitetura alvo;
- #171 contratos V3;
- #172 Agent Registry;
- #175 Agent Router;
- #177 orchestrator;
- #178 testes.

Base validada: main em `dcc4ba8`.

### Verificacao executada
- `npm run typecheck`: passou.
- `npm test`: 35 arquivos e 900 testes do Vitest, mais 8 testes do `node --test`, todos passaram. Inclui os 45 casos de `tests/v3-registry-router.test.ts`.
- `npm audit --omit=dev` e `npm audit`: 0 vulnerabilidades. Isso cobre so as dependencias npm do Worker; nao cobre o orchestrator Python.
- Orchestrator (tarefa 6):
  - `python -m py_compile` nos dois modulos passou.
  - Num venv com as versoes fixadas no `pyproject.toml` (Python 3.15 local), `GET /health` respondeu 200 `{"status":"ok"}`.
  - `/docs` e `/openapi.json` responderam 404, como configurado.
  - O grafo compilado fica em `app.state` e `invoke` devolve `status: initialized`.
  - `pip install --only-binary=:all:` do pacote local funcionou, como faz o Dockerfile.
- **Nao verificado nesta validacao:** o build da imagem Docker (o daemon do Docker Desktop nao estava rodando nesta maquina) e um `pip-audit` das dependencias Python. A evidencia que existe vem do PR #177, registrada pelo implementador: build da imagem, healthcheck do container, execucao nao-root, rotas ausentes com 404 e `pip check`. O #177 nao registra `pip-audit`.

### Requisitos da SPEC do V3
| Requisito | Estado | Evidencia e lacuna |
|---|---|---|
| RF1 Control Plane | Parcial | Workers, `AgentCoordinatorDO`, D1, Vectorize e Queues preservados (`wrangler.jsonc`). **Falta R2:** nao ha binding `r2_buckets` nem uso em `src/`. |
| RF2 LangGraph OSS | Parcial | Esqueleto FastAPI + LangGraph com healthcheck (#177). Faltam o checkpointer PostgreSQL e os grafos de desenvolvimento, evolucao continua e recuperacao autonoma; o grafo tem so o no `initialize`. |
| RF3 Registry e Router | Atendido como biblioteca | Separacao agente/runtime/worker/modelo/provedor em D1 (migration 0019), roteamento deterministico com pesos, fallback e circuit breaker (#172, #175, #178). **Nao esta ligado a nenhuma rota ou ferramenta MCP**, e o estado do circuito fica em memoria por instancia (ver riscos). |
| RF4 Gateways | Parcial | Contratos versionados com as 7 operacoes da SPEC e o Model Gateway (#171). Nao ha adapters (Hermes, OpenHands, OpenCode) nem integracao LiteLLM ou Workers AI pelo contrato V3. |
| RF5 Governanca SuperAI | Parcial | `/superai` autenticado (`src/index.ts`) e orcamento diario com pausa por agente (`src/superai/budget.ts`). O router aplica a politica V3 recebida: kill switch, teto de autonomia e limites de tokens e custo sobre as estimativas (`src/services/agent-router.ts`). Faltam: persistir a politica, reservar ou debitar orcamento no despacho (o router so compara estimativas) e o fallback automatico, porque apos uma falha o consumidor precisa chamar o router de novo. O Web Control Center ainda nao mostra nada do V3. |
| RF6 Seguranca e multi-projeto | Parcial | Credenciais revogaveis por **familia**, nao individuais: um token de `MCP_AGENT_TOKENS` cobre a familia e todos os subagentes dela (`src/auth.ts`), e revogar um subagente exige trocar o token da familia. Perfis V3 isolados por projeto com cascata; provedores, modelos, runtimes e workers sao catalogo global compartilhado entre projetos (migration 0019). Container do orchestrator nao-root (`USER 10001`). Faltam identidade individual por agente e rede com allowlist nas sandboxes; o executor V3 ainda nao existe. |
| RNF Zero Local Dependency | Parcial | Atualizado em 2026-12-21: o orchestrator roda em nuvem, no web service gratuito do Render (`render.yaml`), com checkpoints no PostgreSQL do Supabase. Ainda nao ha fluxo de ponta a ponta: o grafo tem so o no `initialize` e nenhum chamador. |
| RNF sem autoaprovacao, autoelevacao ou desativacao de auditoria | Parcial | **Autoaprovacao:** `review_task` recusa revisor da mesma familia do implementador (`src/services/review.ts`), e o historico do V3 mostra familias distintas em todas as revisoes. Essa comparacao vale para qualquer chamada, inclusive de operador, mas compara familias **declaradas**: so a credencial de agente tem a familia declarada presa a autenticada (`src/mcp/access.ts`). O operador pode declarar qualquer familia como revisora (ver risco 4). **Autoelevacao:** credenciais de agente nao chamam `set_agent_tier`, `set_agent_quota` nem `configure_agent_profile` (`src/mcp/access.ts`), e a troca de trust no registry V3 exige operador. **Auditoria:** nao ha trilha de auditoria dedicada no Worker (nenhuma ocorrencia em `src/`); o registro existente e o log estruturado do Workers, os comentarios de revisao nos PRs e o estado da tarefa no D1. Esse estado guarda so o ultimo veredito (feedback e data sao sobrescritos a cada revisao; o revisor so e gravado quando ainda esta vazio), entao nao serve como trilha. Nao verificado se algum agente consegue desligar a observabilidade, que depende do `wrangler.jsonc` e do deploy por PR. |
| RNF IaC em `infra/` | Nao atendido | Nao ha `infra/`. Ficou no projeto de continuacao `mandeta-devflow-v3-infra`, tarefa 1, do codex. |

Conclusao sobre a SPEC: o V3 entregou a fundacao planejada nestas 8 tarefas (pesquisa, ADRs, contratos, registry, router, esqueleto do orchestrator e testes). A plataforma descrita no Objetivo ainda nao opera de ponta a ponta. Os requisitos marcados como Parcial ou Nao atendido exigem tarefas novas.

### Revisao de seguranca do codigo V3
- **SQL:** todas as consultas do registry e do router usam bind. O unico nome interpolado (tabela em `registerChild`) vem de um literal fixo.
- **Validacao:** entradas validadas por schemas Zod estritos do contrato. Nomes exibidos passam pelo filtro de credenciais (`withoutCredential`).
- **Autorizacao:** `setAgentTrustLevel` exige o sinal de operador, e a regra de trust e repetida no SQL contra democao concorrente. O router recusa grant ou politica de outro projeto e capacidade fora da permissao. Como o registry e o router nao estao expostos em nenhuma rota, ainda nao ha superficie de autorizacao externa; quem expuser precisa montar o contexto de rota a partir da credencial autenticada, nunca do corpo da requisicao.
- **Orchestrator:** imagem base fixada por digest, dependencias **diretas** fixadas (as transitivas de FastAPI, LangGraph e Uvicorn sao resolvidas no build, sem lockfile nem hashes, entao o build nao e reprodutivel nem auditado), instalacao so de wheels, usuario nao-root, documentacao OpenAPI desligada. **Nao ha autenticacao:** hoje so existe `/health`, mas o servico escuta em `0.0.0.0:8000`. Qualquer rota nova precisa de autenticacao, e a porta precisa ficar atras do firewall da IaC.
- **Segredos:** nenhum segredo versionado nos PRs do V3 (GitGuardian passou em todos).

### Riscos e pendencias
1. **Circuit breaker em memoria** (`src/services/agent-router.ts`): cada isolate do Worker tem o proprio estado, entao em producao o breaker so vale dentro de uma instancia. Ele precisa morar num Durable Object antes de o router ser exposto.
2. **Kill switch ambiguo no contrato:** o router trata `killSwitchEnabled: true` como "nada roteia", mas `src/contracts/v3.ts` nao documenta isso. Esse significado precisa ser fixado no contrato.
3. **Circuito so por provedor:** falhas de runtime ou worker nao abrem circuito.
4. **Autoria efetiva da revisao da tarefa 6 nao confirmada:** a aprovacao do PR #177 foi registrada como `claude` (13:37 UTC), fora da sessao que conduziu as demais revisoes. As familias registradas sao distintas (implementador codex), mas a credencial de operador permite registrar como qualquer familia, entao o registro nao prova quem revisou. O PR #154 (exigir `on_behalf` para credencial de operador agindo como agente) trata disso e continua aberto.
5. **Dependencia entre projetos sem garantia:** a tarefa de IaC (`mandeta-devflow-v3-infra` #1) depende do Dockerfile da tarefa 6, ja mergeado, mas o devflow-cloud nao liga tarefas de projetos diferentes.
6. **Contrato:** o orcamento so tem limite por execucao (sem limite diario ou por projeto no V3), `runStatus` com `failed` nao traz motivo, e o cursor de artefatos recusa `=`, `+` e `/` (base64).
7. **CI e cobranca:** a primeira execucao do CI do #171 nao rodou por falha de pagamento da conta do GitHub Actions. As seguintes rodaram, mas vale manter a cobranca em dia, porque o release gate depende do CI.

Conclusao: typecheck, suite completa e auditoria de dependencias passam sem regressao, o que atende ao criterio de aceite da tarefa 8. As lacunas da tabela e os riscos 1 e 2 devem virar tarefas antes de o V3 ser considerado operacional.

## Projeto mandeta-devflow-v3-runtime: Validacao final (tarefa 9) (claude, 2026-12-21)

Escopo: tarefas 1 a 8 do projeto devflow-cloud `mandeta-devflow-v3-runtime`. Todas estao COMPLETE, mergeadas na main e foram revisadas por outra familia:

| Tarefa | PR | Implementou | Revisou |
|---|---|---|---|
| 1 Circuit breaker em Durable Object | #184 | claude | codex |
| 2 Semantica do kill switch e ADR-004 | #195 | antigravity | codex |
| 3 Artefatos V3 em R2 | #188 | codex | claude |
| 4 Model Gateway (Workers AI e OpenAI-compatible) | #186 | claude | codex |
| 5 Checkpointer PostgreSQL no LangGraph | #191 | codex | claude (2 rodadas) |
| 6 Autenticacao das rotas do orchestrator | #193 | claude | codex |
| 7 Lock Python com hashes e pip-audit no CI | #196 | codex | claude |
| 8 Ferramenta MCP `route_agent` | #198 | codex | claude |

Fora do escopo, mas validados porque mexem no mesmo codigo:
- #194 (`mandeta-devflow-v3-runtime-hardening`, tarefa 1): endurece a autenticacao da tarefa 6.
- #197 (`mandeta-devflow-v3-infra`): acrescenta o `render.yaml` e o `infra/README.md`.

Base validada: main em `5a93488`.

### Verificacao executada
- `npm run typecheck`: passou.
- `npx vitest run`: 42 arquivos e 1066 testes, todos passaram.
- `node --test cloud-agents/copilot/smoke.test.mjs scripts/merge-reviewed.test.cjs`: 8 de 8 passaram. Sem os caminhos, `node --test` tambem coleta as suites do Vitest e falha.
- Orchestrator: `python -m pytest`, 45 testes passaram, com PostgreSQL 17 descartavel em Docker.
  - Rodou localmente em Python 3.15.2, com as dependencias instaladas de `requirements.lock`.
  - O job `verify-orchestrator` do CI roda a mesma suite em Python 3.12 e passou no head do #198.
- `npm audit --omit=dev` e `npm audit`: 0 vulnerabilidades.
- `pip-audit --require-hashes -r orchestrator/requirements.lock` (pip-audit 2.10.1): nenhuma vulnerabilidade conhecida. A auditoria cobre so os pacotes Python, nao os pacotes do sistema operacional da imagem.
- Verificacoes feitas durante as revisoes, nesta mesma data:
  - build da imagem Docker do orchestrator;
  - smoke test do container: `GET /health` 200 sem token; `POST /health` e `GET /runs` 401 sem token. Com o token correto, `GET /runs` passou pela autenticacao e respondeu 404, porque a imagem so registra `GET /health`. Sem token, o servico nao sobe. O 200 autenticado vem do teste `test_running_service_gates_every_route_but_health` (`orchestrator/tests/test_auth.py`), que monta uma rota temporaria no app real;
  - mutacoes nas guardas de autenticacao (tarefa 6 e #194), no lock de migracao (tarefa 5) e no escopo do `route_agent` (tarefa 8).

### Requisitos da SPEC do V3 Runtime
| Requisito | Estado | Evidencia e lacuna |
|---|---|---|
| RF1 Circuit breaker duravel | Atendido | `ProviderCircuitDO` (`src/do/provider-circuit.ts`), uma instancia por projeto e provedor, com binding `PROVIDER_CIRCUIT_DO` e migration `v2` no `wrangler.jsonc`. Comportamento preservado: limiar, cooldown, half-open com probe unico, probe cancelado libera o slot. `tests/v3-registry-router.test.ts` cobre estado compartilhado entre instancias, corrida pelo probe e falha do DO (#184). |
| RF2 Kill switch definido | Atendido | `BudgetPolicySchema.killSwitchEnabled` descreve o efeito: bloqueia novos roteamentos do projeto inteiro e nao cancela execucoes em andamento (`src/contracts/v3.ts:33`). `docs/adr/ADR-004-kill-switch.md` registra alcance, permissao do operador e execucoes em andamento. Sem mudanca de comportamento; `CONTRACT_VERSION` continua 3 (#195). |
| RF3 Artefatos em R2 | Parcial | Binding `V3_ARTIFACTS` com o bucket fixo `mandeta-devflow-v3-artifacts`. `src/services/artifacts.ts` valida pelo contrato `collect_artifacts`, isola por prefixo de projeto e run, pagina com cursor compativel e aplica teto global atomico em D1 (migration 0022). 12 casos em `tests/v3-artifacts.test.ts` (#188). **Lacuna:** o servico nao tem chamador em `src/`, nenhuma ferramenta MCP nem rota expoe `collect_artifacts`. Tambem faltam retencao ou exclusao e a reconciliacao de reservas com resultado incerto (ver riscos). |
| RF4 Model Gateway com adapters | Atendido como biblioteca | `src/services/model-gateway.ts`: adapters Workers AI e OpenAI-compatible, validacao de pedido e resposta pelo contrato, usage normalizado em tokens e micro USD, timeout e erros tipados. 16 casos com `fetch` e `AI` simulados (#186). **Lacuna:** sem chamador em `src/`; `MODEL_GATEWAY_OPENAI_BASE_URL` e o secret nao estao configurados no Worker. |
| RF5 Router exposto | Atendido | `route_agent` em `src/mcp/server.ts:668`. Para credencial de agente, o projeto vem da concessao da familia em `V3_ROUTING_CONFIG`; um `project_slug` diferente no corpo e recusado. O operador informa `project_slug` no corpo, e o projeto precisa existir em D1 e ter politica configurada. As capacidades pedidas vem do corpo. Para agente, sao validadas contra a concessao da familia e as capacidades configuradas para o projeto; para operador, so contra as capacidades configuradas para o projeto escolhido (`src/mcp/access.ts`, `resolveRoutingContext`). Permissoes, politica e estimativas nunca vem do corpo. Fora do escopo: `forbidden`. Kill switch ligado: `blocked`. Configuracao ausente ou invalida: `not_configured`. A credencial read-only nao lista a ferramenta. 7 testes de integracao MCP (#198). **Lacuna operacional:** sem `V3_ROUTING_CONFIG`, a ferramenta responde `not_configured`. O relatorio de conclusao da tarefa 8 (codex, 2026-12-21) diz que o binding nao foi configurado em producao; esta validacao nao conferiu o Worker implantado. |
| RF6 Orchestrator | Atendido no codigo; implantado sem fluxo | Checkpointer `AsyncPostgresSaver` com schema dedicado, setup serializado sem deadlock e pool fechado no shutdown (#191). Bearer em toda rota exceto `GET /health`, comparado com `hmac.compare_digest`, com falha fechada sem token (#193, #194). `requirements.lock` com hashes, Dockerfile com `--require-hashes` e job de CI com pytest, pip-audit e build da imagem (#196). **Implantacao (verificada em 2026-12-21):** o web service existe no Render, criado a partir do `render.yaml` (#197), que declara `ORCHESTRATOR_DATABASE_URL` e `ORCHESTRATOR_AUTH_TOKEN` com `sync: false`. `GET /health` responde 200 e `GET /runs` sem token responde 401. O servico so sobe se preparar o schema de checkpoints, entao estar no ar indica que a conexao com o Supabase funcionou no ultimo start; isso e inferencia, nao houve leitura do banco. **Lacunas:** o grafo (`orchestrator/app/graphs/dev_graph.py`) tem so o no `initialize`, nenhuma rota executa o grafo e o Worker nao chama o orchestrator. |
| RNF Contratos versionados | Atendido | As mudancas no contrato deste projeto so acrescentam descricao (`.describe()`), sem quebrar compatibilidade; `CONTRACT_VERSION = 3`. |
| RNF Sem segredo versionado | Atendido | GitGuardian passou em todos os PRs. Segredos so por ambiente: `ORCHESTRATOR_*` no Render com `sync: false`, `MODEL_GATEWAY_OPENAI_API_KEY` e `V3_ROUTING_CONFIG` como bindings do Worker. |
| RNF Branch + PR e revisao por outra familia | Atendido | Todos os PRs tiveram base main, sem empilhamento, e revisor de familia diferente (tabela acima). Correcoes feitas durante a revisao: **(1)** o commit de correcao da tarefa 5 foi escrito pelo codex (`codex exec`) e enviado pelo claude, como registra a mensagem do commit; **(2)** a tarefa 6 teve um parecer CHANGES_REQUESTED do `codex exec` read-only e foi aprovada pelo codex interativo, e os pontos do parecer viraram o #194. |
| RNF Testes | Atendido | Vitest cobre o codigo novo do Worker (`tests/v3-*.test.ts`). Pytest cobre o orchestrator e agora roda no CI (`verify-orchestrator`). |

Conclusao sobre a SPEC: RF1, RF2, RF4 (como biblioteca), RF5 e RF6 (no codigo) estao implementados e testados. O RF3 continua Parcial: o armazenamento em R2 implementa o contrato `collect_artifacts` internamente, mas nenhuma operacao do runtime o expoe. Alem disso, os riscos 1 e 2 da validacao anterior (circuito em memoria, kill switch ambiguo) estao resolvidos. O V3 ainda nao opera de ponta a ponta em producao: artefatos e Model Gateway nao tem chamador, `route_agent` depende de `V3_ROUTING_CONFIG`, que segundo o relatorio da tarefa 8 nao foi configurado em producao, e o orchestrator nao foi implantado.

### Revisao de seguranca
- **Auth do orchestrator:**
  - So `GET /health` e publico; outros metodos e o WebSocket nesse caminho exigem token.
  - O token tem pelo menos 32 caracteres no formato b64token da RFC 6750 e e comparado em tempo constante.
  - Exige exatamente um header `Authorization`.
  - Uma requisicao HTTP a rota protegida que chega antes de o startup carregar o token recebe 503; WebSocket nesse estado e fechado com 1008. A credencial nunca e ecoada na resposta ou no log.
  - O espaco em volta do valor configurado e removido por decisao do operador (ADR memoria 97 em `mandeta-devflow-v3-runtime-hardening`).
- **Isolamento de artefatos:** a chave tem prefixo de projeto e run, e IDs que mudariam o prefixo sao recusados. Testes cobrem projetos e runs com prefixo compartilhado. O teto de bytes e reservado atomicamente em D1 antes do `put` condicional, e as consultas usam bind.
- **Segredos do gateway:**
  - A chave OpenAI-compatible vem de secret e nunca aparece em erro ou log (testes conferem o texto exposto).
  - A URL base exige https, sem credenciais nem query, e `redirect: "manual"` com qualquer 3xx tratado como falha impede vazar a chave por redirecionamento.
  - No adapter OpenAI-compatible, a leitura da resposta HTTP e limitada a 2 MiB. O adapter Workers AI recebe o resultado direto do binding, sem esse limite de leitura.
- **Escopo do `route_agent`:**
  - Credencial de agente so roteia no projeto e nas capacidades da propria concessao.
  - O schema estrito recusa permissoes injetadas no corpo.
  - O operador escolhe o projeto, que precisa existir em D1 e ter politica configurada.
  - Mutacoes que deixam o agente escolher o projeto, ser tratado como operador ou perder a resposta do kill switch fazem os testes falharem.
- **Dependencias:** npm sem vulnerabilidades conhecidas. A imagem do orchestrator instala so wheels do lock com hash SHA-256, e o CI falha em vulnerabilidade Python conhecida.

### Riscos e pendencias
Atualizacao em 2026-12-22: os itens 3 a 6 foram tratados no projeto `mandeta-devflow-v3-runtime-followups`; o estado atual esta na secao dele, abaixo.

1. **Pelo codigo e pelos relatos registrados, o V3 Runtime nao e usado em producao ainda.** O Worker e implantado pelo deploy pos-merge, mas artefatos e Model Gateway nao tem chamador em `src/`, e o `route_agent` responde `not_configured` sem `V3_ROUTING_CONFIG`, que segundo o relatorio da tarefa 8 nao foi configurado. Esta validacao nao inspecionou o Worker implantado nem a conta da Cloudflare. Na data desta validacao, o operador informou que o web service do orchestrator nao existia no Render; em 2026-12-21 ele ja estava no ar (ver RF6). Para operar, falta:
   - dar ao grafo do orchestrator um fluxo real e um chamador no control plane;
   - configurar `V3_ROUTING_CONFIG` no Worker;
   - ligar artefatos e Model Gateway a algum chamador.
2. **Orcamento estatico no `route_agent`:** `remainingBudget` vem da configuracao e nao diminui com o uso. Qualquer despacho futuro precisa reservar orcamento contra um registro autoritativo.
3. **Artefatos:**
   - reservas com resultado incerto ficam presas, sem ferramenta de reconciliacao;
   - nao ha exclusao nem retencao, entao ao atingir 9e9 bytes o servico recusa toda gravacao que aumente o total contabilizado; substituicoes do mesmo tamanho ou menores continuam possiveis (`tests/v3-artifacts.test.ts`);
   - a migration `0022_v3_artifact_quota.sql` divide o numero 0022 com `0022_learning_draft_source.sql`.
4. **Lock Python sem conferencia de drift:** nada no CI verifica se `requirements.lock` corresponde ao `pyproject.toml`.
5. **Memoria desatualizada no devflow-cloud:** a memoria 85 (Workers KV) ja foi substituida pela memoria 86 (R2 com teto de 9e9 bytes), entao nao falta criar ADR novo.
6. **Retencao de checkpoints:** o checkpointer guarda historico por thread sem poda. O banco do Supabase free tem cerca de 500 MB, segundo o ADR da memoria 91 do devflow-cloud. O README do orchestrator pede uma politica de retencao, mas nao cita o limite.
7. **Planos gratuitos do orchestrator:** o projeto Supabase free pode pausar apos uma semana sem atividade, e o orchestrator ainda nao recebe trafego real. Com o banco pausado, o proximo start do Render falha ate o projeto ser retomado.

Conclusao: typecheck, Vitest, testes Node e pytest passam sem regressao, e cada requisito da SPEC foi conferido com evidencia acima, o que atende aos criterios de aceite da tarefa 9. Atender a tarefa de validacao nao e o mesmo que atender todos os requisitos: o RF3 segue Parcial, e a lacuna dele (nenhuma operacao do runtime expoe `collect_artifacts`) precisa de tarefa nova, assim como os itens 1 a 7.

## Projeto mandeta-devflow-v3-runtime-followups: Validacao final (tarefa 6) (claude, 2026-12-22)

Escopo: tarefas 1 a 5 do projeto devflow-cloud `mandeta-devflow-v3-runtime-followups`, que fecha as lacunas da validacao anterior. Todas estao COMPLETE, mergeadas na main e revisadas por outra familia:

| Tarefa | PR | Implementou | Revisou |
|---|---|---|---|
| 1 Ferramenta MCP `collect_artifacts` | #204 | codex | claude (2 rodadas) |
| 2 Reconciliacao e exclusao de artefatos | #202 | claude | codex (6 rodadas) |
| 3 Drift do lock Python no CI | #212 | codex | claude |
| 4 Retencao de checkpoints | #209 | claude | codex (2 rodadas) |
| 5 `V3_ROUTING_CONFIG` e ADR-005 | #214 | antigravity | claude (2 rodadas) |

Base validada: main em `5c5f62e`. O PR desta tarefa acrescenta, alem do relatorio, um teste em `tests/v3-artifacts.test.ts` (ver Revisao de seguranca). A tarefa previa so este arquivo; o operador aprovou incluir o teste no escopo em 2026-12-22.

### Verificacao executada
- `npm run typecheck`: passou.
- Vitest completo, em duas partes (`--shard=1/2` e `--shard=2/2`): 46 arquivos e 1153 testes, todos passaram. Com o teste novo, o arquivo de artefatos passa com 46 casos.
- Testes Node do `npm test` (`cloud-agents/copilot/smoke.test.mjs`, `scripts/merge-reviewed.test.cjs`, `scripts/mcp-health.test.mjs`): 17 de 17 passaram.
- Orchestrator: `python -m pytest`, 71 testes passaram.
  - Rodou em Python 3.15.2 com as versoes de `requirements.lock`, em uma copia cujo `conftest.py` aponta para um PostgreSQL 19 local descartavel, porque o Docker nao estava ativo.
  - O job `verify-orchestrator` roda a mesma suite sem alteracao, em Python 3.12 e PostgreSQL 17, e passou no commit `5c5f62e`.
- `npm audit`, `npm audit --omit=dev` e `pip-audit --require-hashes -r requirements.lock`: nenhuma vulnerabilidade conhecida.
- CI do commit `5c5f62e`: `verify`, `verify-orchestrator`, `verify-extensao-mcp` e `verify-hermes-cloud-agent` passaram.
- Servico no Render: `GET /health` responde 200.

### Requisitos da SPEC
| Requisito | Estado | Evidencia e lacuna |
|---|---|---|
| RF1 Coleta de artefatos exposta | Parcial | `collect_artifacts` em `src/mcp/server.ts` lista os metadados de um run pelo contrato V3, com cursor. Para agente, o projeto vem da concessao em `V3_ROUTING_CONFIG` (`resolveArtifactProject`, `src/mcp/access.ts`); o operador informa `project_slug` de um projeto existente. O `projectId` do contrato nao e aceito no corpo. So leitura; gravacao, exclusao e conteudo nao sao expostos. 6 testes em `tests/v3-collect-artifacts.test.ts`. **Lacuna:** a SPEC pede list e get de metadados, e so ha list. O contrato V3 nao define o get. A listagem traz os mesmos metadados, mas quem ja tem o `artifactId` precisa paginar o run. |
| RF2 Cota de artefatos recuperavel | Atendido como biblioteca | `reconcile`, `delete`, `deleteRun` e `release` em `src/services/artifacts.ts`, com uma chave R2 por gravacao (migration 0023, memoria 106). A reserva so e liquidada quando o `v3WriteId` confere; os bytes so saem do contador depois que o conteudo e esvaziado no R2. Teto de 9e9 bytes mantido. 46 casos em `tests/v3-artifacts.test.ts`. **Lacuna:** nenhum codigo de `src/` chama essas operacoes, nem `put`. Hoje isso nao retem bytes, porque nada grava artefatos. **Condicoes de operacao (memoria 106):** cada chamada esvazia ate 100 versoes; um run com 101 so devolve o saldo depois de chamar `release`. Cada versao descartada deixa um objeto vazio permanente no R2. Esses objetos nao podem ser apagados nem expirar por regra de ciclo de vida, senao uma gravacao atrasada pode ocupar bytes fora do contador. O teto limita bytes, nao o numero mensal de operacoes no R2. |
| RF3 Lock Python sem drift | Atendido | O job `verify-orchestrator` instala o uv 0.14.0 com hash fixo, regenera o lock e falha se o corpo regenerado for diferente do versionado (#212). **Limites:** as tres linhas de cabecalho, com o comando documentado, e diferencas de CRLF ficam fora da comparacao; a regeneracao parte dos pins atuais, entao um hash apagado a mao de uma versao mantida nao e acusado (memoria 108). |
| RF4 Retencao de checkpoints | Parcial | `orchestrator/app/retention.py`: threads paradas ha mais de `ORCHESTRATOR_CHECKPOINT_RETENTION_DAYS` dias ficam so com o checkpoint mais recente de cada namespace, ao subir e a cada 6 horas. O `render.yaml` define 7, e o operador confirmou esse valor no painel. Sem a variavel nada e apagado. **Lacuna:** a politica configuravel existe, mas a compatibilidade com o limite de cerca de 500 MB nao foi demonstrada. A poda e por idade, nao por tamanho: uma thread sempre ativa cresce sem ser podada, e o ultimo checkpoint nunca sai. **Limites:** a thread e pulada, com erro no log, se a ordenacao do banco nao seguir a ordem dos IDs; o checkpoint mantido perde o vinculo com o pai podado, o que o operador aceitou no #209. Nenhuma varredura em producao foi verificada; o `/health` nao a confirma. |
| RF5 Documentacao de roteamento | Atendido | `docs/V3_ROUTING_CONFIG.md`, com formato, regras, erros e exemplo conferido contra as funcoes reais na revisao do #214, e `docs/adr/ADR-005-authoritative-budget.md`. |
| RNF Contratos versionados | Atendido | `src/contracts/v3.ts` nao mudou neste projeto; `CONTRACT_VERSION` continua 3. |
| RNF Sem segredo versionado | Atendido | GitGuardian passou nos cinco PRs. |
| RNF Migration aplicada nunca renomeada | Atendido | Desde a validacao anterior so ha arquivos novos em `migrations/`; o par `0022_*` ficou como estava. |
| RNF Branch + PR e revisao por outra familia | Atendido | Os cinco PRs tiveram base main, sem empilhamento, e foram aprovados por outra familia. |
| RNF Testes | Atendido | Vitest cobre o codigo do Worker e pytest cobre a retencao. |
| RNF Planos gratuitos | Verificado em parte | **Render:** o `render.yaml` declara `plan: free`; o plano em uso no painel nao foi conferido. **Cloudflare:** testes mantem os metodos de artefatos dentro de 50 consultas D1 por chamada, o limite do plano gratuito; o plano da conta nao foi conferido. **Supabase:** nada foi verificado sobre o plano. |

### Revisao de seguranca
Nesta validacao, protecoes de `collect_artifacts` e do servico de artefatos foram desligadas uma a uma, em copias, com um controle sem alteracao que passou:
- **Escopo do `collect_artifacts`:** aceitar projeto diferente da concessao, tratar agente como operador ou aceitar `projectId` do corpo faz os testes falharem. A credencial read-only nao recebe a ferramenta.
- **Exclusao e cota:** ignorar o teto, o prazo de reconciliacao ou o escopo do run, ou liberar bytes antes de esvaziar o R2, faz os testes falharem.
- **Conferencia do `v3WriteId` na reconciliacao:** nenhum teste acusava a remocao dessa regra, embora o codigo estivesse certo. O teste novo cobre o caso (a chave guarda um objeto que nao e da gravacao) e falha sem a regra.
- **Poda de checkpoints:** a poda nao pode ser desfeita, por isso exige configuracao explicita. A checagem de inatividade e a exclusao usam o mesmo snapshot, uma instancia poda por vez, e erros registram so tipo e codigo. As mutacoes dessas regras foram feitas na revisao do #209.
- **uv no CI:** versao e SHA-256 do wheel fixos, instalado com `--require-hashes` so do PyPI; o hash foi conferido com o PyPI na revisao do #212.

### Riscos e pendencias
Dos riscos da validacao anterior, os itens 4 (drift do lock) e 5 (memoria desatualizada) estao resolvidos. O item 6 (checkpoints) esta parcialmente resolvido. No item 3, a reconciliacao e a exclusao existem como biblioteca, e o par `0022_*` fica como esta por decisao da SPEC.

Riscos que ja existiam e continuam abertos:
1. **O V3 ainda nao opera de ponta a ponta** (item 1 anterior). Model Gateway e gravacao de artefatos nao tem chamador, e o grafo do orchestrator tem um so no e nenhum chamador. Para agentes, `route_agent` e `collect_artifacts` dependem de `V3_ROUTING_CONFIG`; esta validacao nao conferiu se ele esta configurado em producao.
2. **Orcamento estatico** (item 2 anterior): o ADR-005 registra a decisao de reservar contra estado autoritativo; falta implementar junto com o despacho.
3. **Tamanho do banco de checkpoints** (item 6 anterior): falta medir o uso do Supabase contra o limite de cerca de 500 MB e confirmar uma varredura em producao.
4. **Pausa do Supabase por inatividade** (item 7 anterior): sem mudanca.

Riscos identificados nesta etapa:
5. **Manutencao de artefatos sem acionador:** antes de algo gravar artefatos em producao, e preciso definir quem chama `reconcile`, `delete` e `release`, uma politica de retencao e o acompanhamento das operacoes mensais do R2.
6. **Consulta de um artefato isolado:** falta o get de metadados da SPEC (RF1), que exige acrescentar a operacao ao contrato V3, ou uma decisao de que a listagem basta.

Conclusao: typecheck, Vitest, testes Node e pytest passam sem regressao, e cada requisito da SPEC foi conferido com a evidencia acima, o que atende aos criterios de aceite da tarefa 6. Isso nao significa que todos os requisitos estejam completos: RF1 e RF4 ficam Parciais, o RF2 so existe como biblioteca, e os itens 1 a 6 seguem abertos.

## Projeto mandeta-devflow-v3-operation: Validacao final (tarefa 10) (claude, 2026-12-23)

Escopo: tarefas 1 a 9 do projeto devflow-cloud `mandeta-devflow-v3-operation`, que parte dos riscos 1 a 6 da secao anterior.

| Tarefa | PRs | Implementou | Revisou |
|---|---|---|---|
| 1 Estado do orchestrator | #219, #243 | claude | codex (2 rodadas) |
| 2 Vigilancia diaria | #223, #242 | claude | codex (3 rodadas) |
| 3 `collect_artifacts` por ID | #244 | antigravity | codex |
| 4 Manutencao de artefatos | #222, #245 | claude | codex (4 rodadas) |
| 5 ADR-006 | #218 | claude | codex |
| 6 Orcamento autoritativo | #220 | claude | codex |
| 7 Run V3 no Worker | #226, #241 | claude | codex (2 rodadas) |
| 8 Grafo no orchestrator | #228, #230 | claude | codex |
| 9 Guia de operacao | #246, #251 | antigravity e claude | codex (11 pareceres) e claude (2) |

As tarefas 1 a 9 estao COMPLETE. O #246 foi mergeado por decisao do operador antes do veredito do codex sobre o head final `71fec70`; os pareceres anteriores, sobre outros heads, pediam mudancas, e o do head final tambem pediu. As correcoes entraram pelo #251, aprovado no head `08ee704` antes do merge. No #251 o operador definiu que o custo de runs dentro do limite diario nao bloqueia e, na ultima rodada, limitou a revisao as correcoes daquela rodada: o que foi achado no resto do guia ficou para uma tarefa separada (risco 3).

Base da execucao local: main em `618babf`. Ate 2026-12-28 entraram depois dela:
- #251 (`868ce13`), que muda so `docs/V3_OPERATIONS.md`;
- #249 (`29950c7`), com a primeira versao desta secao, mergeado pelo operador antes da revisao do codex;
- #254 (`27ba410`), de fora deste projeto, que muda `src/superai/hermes.ts` e `tests/superai-hermes-learning.test.ts`. Nao toca no V3.

O #252 corrige a versao do #249 e muda so este arquivo. Depois de `618babf` a suite completa rodou so no CI.

### Verificacao executada
No CI, a suite inteira passou nos seis heads revisados do #252. O CI testa o merge do PR com a main daquele momento:

| Head do #252 | Main | Vitest (55 arquivos) | Node | pytest | Run |
|---|---|---|---|---|---|
| `3b33fe7` | `29950c7` (merge testado: `2516a4d`) | 1477 de 1477 | 20 | 157 | [51400780924](https://github.com/Lucasltx1/mandeta-devflow-mcp/actions/runs/51400780924) |
| `b305f1c` | `27ba410` (merge testado: `be8205c`) | 1481 de 1481 | 20 | 157 | [52286416088](https://github.com/Lucasltx1/mandeta-devflow-mcp/actions/runs/52286416088) |
| `ae94fa4` | `27ba410` (merge testado: `413067f`) | 1481 de 1481 | 20 | 157 | [52287799343](https://github.com/Lucasltx1/mandeta-devflow-mcp/actions/runs/52287799343) |
| `4f31290` | `27ba410` (merge testado: `318175a`) | 1481 de 1481 | 20 | 157 | [52289022502](https://github.com/Lucasltx1/mandeta-devflow-mcp/actions/runs/52289022502) |
| `a3017e6` | `27ba410` (merge testado: `37b50cb`) | 1481 de 1481 | 20 | 157 | [52290011261](https://github.com/Lucasltx1/mandeta-devflow-mcp/actions/runs/52290011261) |
| `90feaf9` | `a245f03` (merge testado: `79678c8`) | 1482 de 1482 | 20 | 157 | [52291399752](https://github.com/Lucasltx1/mandeta-devflow-mcp/actions/runs/52291399752) |

Dos testes a mais, 4 vem do #254 e 1 do #255. Typecheck passou nas seis; o pytest usa Python 3.12 e PostgreSQL 17. Os commits seguintes do #252 mudam so este arquivo, e o resultado deles esta nos checks do PR.

Os itens abaixo sao a execucao local do claude, em 2026-12-23, sobre `618babf`.
- `npm run typecheck`: passou.
- Vitest completo, em tres partes simultaneas: 55 arquivos e 1477 testes; 1476 passaram na primeira execucao. O caso `reconcileAll pages through every active skill, past any single page` (`tests/skills.test.ts`) passou do limite de 20 s com as partes em paralelo. O arquivo sozinho passou inteiro, com 80 de 80. O caso nao e do V3, mas pode voltar a falhar em maquina carregada.
- Testes Node do `npm test`: 20 de 20 passaram.
- Orchestrator: 157 testes passaram com `python -m pytest`, um arquivo por processo.
  - Rodou em Python 3.15.2 com as versoes de `requirements.lock`, em copias cujo `conftest.py` aponta para um PostgreSQL 19 local descartavel, porque o Docker nao estava ativo.
  - O job `verify-orchestrator` roda a suite sem alteracao, em Python 3.12 e PostgreSQL 17, e passou no commit `618babf`.
- Workflow Deploy do commit `618babf` ([run 51370593063](https://github.com/Lucasltx1/mandeta-devflow-mcp/actions/runs/51370593063)): `verify`, `verify-orchestrator`, `verify-extensao-mcp`, `verify-hermes-cloud-agent`, `release-gate` e `deploy` passaram.
- `pip-audit --require-hashes -r requirements.lock`: nenhuma vulnerabilidade conhecida.
- `npm audit`: **uma vulnerabilidade de severidade baixa**, tambem com `--omit=dev`: `hono` anterior a 4.13.26 (GHSA-fchq-xxfc-3c5m), trazido por dependencia; o lock tem 4.13.23. O aviso trata dos adaptadores de AWS Lambda, e nenhum codigo de `src/` importa `hono`.

### Producao
Consulta so de leitura feita pelo claude em 2026-12-23, pelas ferramentas do MCP e pelos logs do Worker no painel da Cloudflare. O codex nao teve acesso a esses dados, entao **esta subsecao nao tem conferencia independente**. Horarios de Brasilia.
- **Run real `first-run-20261222`:** `run_status` devolve `succeeded` e `collect_artifacts` devolve um artefato, `output`, `text/markdown`, 2290 bytes. Com `artifactId` inexistente a lista vem vazia.
  - Pelos registros feitos em 2026-12-22: 1 geracao, 1 gravacao, 947 tokens e 79 milionesimos de dolar. O valor em dolar e contabil, calculado pelo preco de tabela; a cobranca na conta nao foi conferida. Esses numeros nao foram lidos de novo nesta validacao.
  - O run ficou 24 minutos na fila (13:43 a 14:07): uma entrega foi recusada pelo orchestrator com 401, e a do cron das 14:07 foi aceita. Isso mostra a reentrega depois de um erro de credencial, nao um despertar do Render.
  - **O documento gerado nao era confiavel.** Segundo o #240, ele inventou comandos (`link_flow.py`, `kill_switch.py`) e um local para guardar tokens. O #240 passou a enviar arquivos da tarefa ao modelo e a proibir invencoes, mas registra que isso reduz o problema sem elimina-lo, e nao foi testado com o modelo real. `succeeded` mostra que o fluxo terminou, nao que o texto serve para uso.
  - **Ele e anterior aos PRs #240, #241, #243 e #245.** Nenhum run foi executado com a versao atual; a autorizacao do operador cobria um so.
- **Roteamento:** `route_agent` devolve `selected`, com o agente `writer`, Workers AI e `granite-4.0-h-micro`.
- **Vigilancia diaria:** rodou as 06:00 com varredura `succeeded`, banco com 11.384.499 bytes (2,3% de 500 MB) e 212.992 bytes no schema de checkpoints. Rodou antes do deploy do #242. A primeira execucao da versao atual estava prevista para 2026-12-24 e nao foi consultada para este relatorio.
- **Manutencao de artefatos:** 24 execucoes em 24 horas, todas no minuto 17. A das 12:17, posterior ao deploy do #245, terminou com `failed: 0` e sem trabalho pendente. Nenhuma liberacao real foi observada.
- **Cota do Workers AI esgotada:** as 12:48 o Worker registrou o erro 4006, com os 10.000 Neurons gratuitos do dia usados. `query_memory` com texto respondeu `internal_error`. O consumidor da cota nao foi identificado.

### Requisitos da SPEC
| Requisito | Estado | Evidencia e lacuna |
|---|---|---|
| RF1 Estado do orchestrator | Atendido | `GET /status` com Bearer, em `orchestrator/app/main.py`; 11 testes em `test_status.py`. Em producao, a vigilancia leu tamanho e varredura. O log sem dados de conexao (#243) foi testado com o pool real, nao com o Supabase fora do ar. |
| RF2 Vigilancia diaria | Atendido | `src/services/orchestrator-watch.ts`: uma vez por dia, com avisos para servico sem resposta, varredura com falha e banco acima de 80% de 500 MB. Execucao observada em producao. Os avisos aparecem em `list_operator_actions`; `tests/orchestrator-watch.test.ts` confere que cada um abre uma vez e se resolve. **Lacuna:** nenhum aviso foi disparado em producao, e falta evidencia da execucao da versao do #242. |
| RF3 Consulta de um artefato | Atendido | `artifactId` opcional, recusado junto de `cursor`; `CONTRACT_VERSION` continua 3. Conferido em producao com ID inexistente; com ID existente, so nos testes. |
| RF4 Manutencao de artefatos | Atendido | `manage_artifacts`, so do operador, e limpeza de hora em hora com lease. Os testes exigem no maximo 50 consultas D1 por execucao; a revisao do #245 mediu 43 com lote cheio e retencao ligada. **Lacuna:** exclusao, liberacao e reconciliacao so foram exercitadas em testes. |
| RF5 Primeiro fluxo definido | Atendido | ADR-006, aprovada pelo operador em 2026-12-22 na versao `fc6b25f`, antes do merge. |
| RF6 Orcamento autoritativo | Atendido | `src/services/run-budget.ts` e migration 0026: a checagem do saldo e a reserva ficam na mesma instrucao SQL. Testes em `tests/v3-run-budget.test.ts`: de 12 reservas simultaneas, so as 3 que cabem no limite sao aceitas; a liquidacao troca a reserva pelo uso real e devolve a sobra; repetir reserva, liquidacao ou liberacao nao cobra duas vezes; projetos diferentes nao dividem saldo, mesmo com o mesmo ID de run. **Limite do controle:** ele limita as reservas, nao o gasto. O uso real pode passar da reserva e do teto; nesse caso e gravado inteiro, o saldo vai a zero e novas reservas sao recusadas (ADR-005). |
| RF7 Fluxo no Worker | Atendido | `start_run`, `run_status` e `cancel_run`. Os testes percorrem o fluxo inteiro (`tests/v3-runs.test.ts`), e o run real passou por rota, reserva, geracao, artefato e liquidacao. **Lacuna:** cancelamento e falhas terminais (`generation_failed`, `artifact_write_failed`, `deadline_exceeded`) so foram exercitados em testes. Em producao houve so uma entrega recusada, refeita depois. O conteudo gerado pelo run real tinha informacao inventada (risco 2). |
| RF8 Fluxo no orchestrator | Atendido | `orchestrator/app/graphs/dev_graph.py`. Em `orchestrator/tests/test_runs.py`, um teste interrompe o servico antes e depois de cada chamada ao Worker, com e sem o checkpoint preservado, e confirma uma unica geracao; ele usa checkpoints em memoria (`InMemorySaver`). Os ensaios usam um Worker simulado (`fake_worker.py`). Com PostgreSQL ha um ensaio de reinicio, em um ponto so: depois da geracao e antes da gravacao. A garantia de uma unica geracao nao cobre uma interrupcao durante a propria geracao: nesse caso o Worker pode chamar o modelo uma segunda vez e cobra a tentativa perdida pelo valor maximo (`tests/v3-runs.test.ts`). **Lacuna:** os outros pontos de interrupcao nao foram testados com PostgreSQL, e a retomada apos reinicio nao foi observada no Render. |
| RF9 Operacao documentada | **Parcial** | `docs/V3_OPERATIONS.md` cobre ativar, verificar, parar e recuperar. O #251 foi aprovado pelo codex com a ultima revisao limitada as correcoes daquela rodada; em rodada anterior, ele validou localmente as 13 consultas SQL e os 6 exemplos JSON. As instrucoes de recuperacao do risco 3 foram corrigidas depois, em uma tarefa separada. **Lacuna:** nenhum comando do guia foi executado em producao na versao final, e nenhum operador o seguiu do inicio ao fim. |
| RNF Custo zero | Verificado em parte | O painel da Cloudflare indica Workers Free, e o `render.yaml` declara `plan: free`. O run so usa o adaptador do Workers AI, sem provedor pago de reserva (`callModel`, em `src/services/run-steps.ts`). Os planos do Render e do Supabase nao foram conferidos nos paineis, nem a CPU por etapa contra os 10 ms do Workers Free. A cota gratuita de IA e um limite real: ver Riscos. |
| RNF Render dorme | Atendido | Timeout nos dois sentidos; o estado do run fica no D1. O Render tenta cada chamada ate 3 vezes quando ha falha de rede, timeout, `429` ou `5xx`, e o cron do Worker tenta entregar de novo os runs admitidos que estao parados, ate o prazo de 2 horas de cada um. No run real, o cron refez uma entrega recusada com 401. **Lacuna:** nenhum despertar do Render durante um run foi observado. |
| RNF Kill switch e projeto pela credencial | Atendido, com excecoes | **Projeto:** para os agentes, vem da concessao da credencial, e um projeto diferente no pedido e recusado. A credencial do operador e o token interno do Render sao excecoes ao "nunca do corpo" da SPEC; ver Revisao de seguranca. **Kill switch:** os testes confirmam a recusa quando a trava ja esta ligada no inicio da chamada. **Limite:** ligar a trava nao confirma uma parada; ver Revisao de seguranca. O kill switch nao foi acionado em producao. |
| RNF Segredos | **Verificado em parte** | Ver "Segredos", na Revisao de seguranca. Repositorio e parte dos logs tem evidencia; os valores e os locais efetivos no Worker e no Render nao foram conferidos. |
| RNF Tombstones do R2 | Atendido no codigo | A limpeza esvazia o objeto e nunca o apaga. As regras de ciclo de vida do bucket nao foram conferidas. |
| RNF Contratos e migrations | Atendido | Mudanca aditiva em `src/contracts/v3.ts`. Desde `5c5f62e` ha so arquivos novos em `migrations/` (0026 a 0031). |
| RNF Branch, PR e revisao antes do merge | **Parcial** | Todos os PRs tiveram base main. A revisao por outra familia veio **depois** do merge em #218, #219, #220, #222, #223, #226, #228 e #230, e tambem no #246, cujas correcoes (#251) foram aprovadas antes do merge. O #249, com a primeira versao desta secao, tambem foi mergeado antes da revisao, e o codex depois pediu mudancas nele. Os PRs de apoio #227 (correcao da ADR-006), #229 (cadastro de agente V3), #232 e #234 (configuracao e ativacao), #237 (`GET /mcp`) e #240 (arquivos da tarefa no prompt) foram mergeados sem revisao de outra familia registrada. |
| RNF Testes | Atendido | Vitest e pytest com sucesso, falha e concorrencia. |

### Revisao de seguranca
Onze protecoes foram desligadas uma a uma pelo claude, cada uma trocando uma condicao em uma copia do codigo, com `npx vitest run <arquivo>`. **E um ensaio do autor, sem log anexado ao PR.** Foi repetido em 2026-12-28 sobre o mesmo `src/` e `tests/` de `618babf`: o controle sem alteracao passou (124 testes nos quatro arquivos) e, em cada caso, falharam so os testes da propria regra.

| Condicao retirada | Onde | Teste que falhou |
|---|---|---|
| Comparar o Bearer do orchestrator | `src/run-routes.ts` | `v3-runs`: accepts only the orchestrator token on its routes, and that token nowhere else |
| Recusar token do orchestrator igual a um do MCP | `src/auth.ts` | `v3-runs`: closes its routes and /mcp while the token repeats an MCP bearer (3 casos) |
| Projeto igual ao da concessao | `src/mcp/access.ts` | `v3-collect-artifacts`: rejects out-of-scope projects and agents without a grant |
| Cancelar so o run da propria familia | `src/services/runs.ts` | `v3-runs`: is refused to another family (e mais 1) |
| `manage_artifacts` so para o operador | `src/mcp/access.ts` | `v3-artifact-maintenance`: is refused to agents and not offered to the read-only credential |
| Exigir `confirm=true` para excluir | `src/mcp/server.ts` | `v3-artifact-maintenance`: deletes only with confirmation, and only in the given run |
| Gravar so com a posse da etapa | `src/services/artifacts.ts` | `v3-runs`: publishes nothing after the run was cancelled (e mais 2) |
| Conferir o limite ao reservar | `src/services/run-budget.ts` | `v3-run-budget`: never lets concurrent reservations exceed the limit (e mais 1) |
| Liquidar uma vez so | `src/services/run-budget.ts` | `v3-run-budget`: does not charge twice when an operation is repeated |
| Kill switch | `src/services/runs.ts` | `v3-runs`: respects the kill switch and creates nothing (e mais 1) |
| `V3_RUNS_ENABLED` igual a `true` | `src/services/runs.ts` | `v3-runs`: is off by default and creates nothing (e mais 2) |

**Projeto pela credencial:** o isolamento demonstrado e o das familias de agentes no MCP (`src/mcp/access.ts`; teste "limits agents to their grant and hides the tools from the read-only credential", em `tests/v3-runs.test.ts`). Duas credenciais nao seguem a redacao literal da SPEC, "nunca do corpo":
- **Operador:** escolhe o projeto em `project_slug`, no pedido.
- **`V3_ORCHESTRATOR_TOKEN`:** e um so para todos os projetos. Nas duas rotas que ele abre, `projectId` e `runId` do corpo escolhem o run; agente, modelo e limites vem do D1. A ADR-006 preve isso. **Risco:** quem tiver esse token alcanca runs ja admitidos e ainda nao encerrados de qualquer projeto. As condicoes estao em `src/services/run-steps.ts`.

**Limites do kill switch:** ele impede criar ou admitir runs nas chamadas de `start_run` que comecam depois de a trava estar em vigor. Ligar a trava, sozinho, nao confirma uma parada:
- **Chamada em andamento:** `start_run` le a politica uma vez, no comeco (`src/mcp/server.ts`), e usa essa leitura ate admitir o run (`blockReason`, em `src/services/runs.ts`). Uma chamada que leu a politica antiga ainda pode criar e admitir um run depois de a trava ser ligada. Esse intervalo foi visto no codigo e nao tem teste.
- **Runs ja admitidos** continuam. Se a chamada identica de um run ativo, sem etapa em andamento, for repetida, o Worker tenta entrega-lo de novo ao Render mesmo com a trava ligada (`startRun`, em `src/services/runs.ts`). O Render pode recusar a entrega, mas a trava nao a impede.

Para confirmar uma parada e preciso seguir "Parada total", na secao 6 do guia. Depois de remover o token do orchestrator, cancelar os runs ativos e publicar `V3_RUNS_ENABLED` com `"false"` e esperar o deploy terminar, ela exige, nesta ordem:
1. prova de que as chamadas antigas nao podem mais criar runs. Para uma chamada sem resposta, a unica prova aceita e ja existir em `v3_runs` um run do mesmo projeto com o `runId` ou o `requestId` dela, mesmo que a chamada ainda esteja em andamento;
2. cancelar o que entrou nesse intervalo, ate a lista de runs ativos ficar vazia.

**Segredos:**
- **Repositorio:** o check `GitGuardian Security Checks` passou no head final dos PRs das tarefas 1 a 9 e do #249, consultados em 2026-12-28: #218 `8bcf71a`, #219 `1ce7a68`, #220 `0ba051e`, #222 `6ca2d89`, #223 `4400bd6`, #226 `7144472`, #228 `9ca268f`, #230 `ad38a12`, #241 `2bee0dc`, #242 `469b62d`, #243 `3a00e43`, #244 `7b414fe`, #245 `ef66b2a`, #246 `71fec70`, #249 `305641b` e #251 `08ee704`. No #252, passou em `3b33fe7`, `b305f1c`, `ae94fa4`, `4f31290`, `a3017e6` e `90feaf9`. Uma busca do claude por formatos comuns de token nos arquivos versionados so achou valores ficticios de teste.
- **Local de cadastro, conferido so nos arquivos:** no `render.yaml`, `ORCHESTRATOR_DATABASE_URL`, `ORCHESTRATOR_AUTH_TOKEN` e `V3_ORCHESTRATOR_TOKEN` estao com `sync: false`, sem valor. O guia manda cadastrar os dois tokens do Worker com `wrangler secret put`.
- **Logs e avisos, por testes:**
  - driver do PostgreSQL: `test_status.py` confere que endereco, usuario e banco nao saem no log quando a conexao nao abre ou se perde;
  - erros de configuracao do orchestrator: `test_auth.py` e `test_runs.py` conferem que a mensagem nao repete o token;
  - vigilancia: `tests/orchestrator-watch.test.ts` confere que logs e avisos nao trazem o token nem o texto devolvido pelo servico;
  - Model Gateway: `tests/v3-model-gateway.test.ts` confere que erros e logs nao trazem a chave nem o prompt.
- **Sem evidencia:** nenhum teste procura segredos nos logs `v3.run.*`; pela leitura do codigo, eles recebem IDs, contadores, codigos e, em dois casos, o objeto do erro. O logger do Worker oculta valores de campos com nome sensivel (`src/logger.ts`), mas nao o texto da mensagem nem da pilha de um erro, e essa regra nao tem teste proprio. O mesmo vale para `v3.artifacts.settle_failed` e `v3.artifacts.release_failed`, que tambem registram o erro. Nesta validacao nao foram conferidos os segredos cadastrados no Worker e no Render, nem se ha segredos nos logs reais dos dois.

### Riscos e pendencias
Dos riscos da secao anterior, estao resolvidos o 2 (orcamento estatico), o 3 (tamanho do banco e varredura), o 5 (manutencao sem acionador) e o 6 (consulta isolada). O 1 (ponta a ponta) foi demonstrado por um run. No 4 (pausa do Supabase), agora ha aviso, mas nada impede a pausa.

Continuam abertos:
1. **Cota diaria do Workers AI.** Runs, busca semantica, memorias e SuperAI dividem os mesmos 10.000 Neurons por dia, e ela acabou em 2026-12-23. Sem cota, um run pode falhar; as regras de encerramento estao em `stopReason`, em `src/services/runs.ts`. A cota renova as 21:00 de Brasilia. Falhas de geracao so foram exercitadas em testes. O `internal_error` foi observado em `query_memory`, nao em um run. Falta descobrir quem consome a cota e avisar o operador. A volta do servico depois da renovacao nao foi conferida para este relatorio.
2. **Um unico run real**, em versao anterior a atual, e com conteudo inventado. A correcao do #240 nao foi testada com o modelo real. Ate haver evidencia, uma pessoa precisa revisar todo documento gerado, e nenhum comando ou local de segredo citado nele deve ser usado sem conferir na documentacao do projeto. Repetir o run exige nova autorizacao do operador.
3. **Instrucoes do guia corrigidas em uma tarefa separada**, em `docs/V3_OPERATIONS.md`, depois desta validacao: `401` antigo, repeticao de `start_run`, pendencias de artefatos, log `mcp.artifacts_delete`, logs do run, aumento de orcamento e limite do kill switch. As regras foram conferidas no codigo. **Continua aberto, e mantem o RF9 Parcial:** nenhum comando do guia foi executado em producao na versao final, e nenhum operador o seguiu do inicio ao fim.
4. **PRs sem revisao de outra familia:** #227, #229, #232, #234, #237 e #240.
5. **Vigilancia do #242**: falta conferir a primeira execucao, prevista para 2026-12-24 as 06:00.
6. **ADR-007** (retencao de artefatos) segue com status Proposto; a expiracao por idade continua desligada por padrao.
7. **`hono`**: atualizar o lock para 4.13.26 ou superior.
8. **Ambientes nao conferidos:** segredos e planos no Render e no Supabase, segredos no Worker, CPU por etapa e regras de expiracao do bucket R2.

Conclusao: typecheck, Vitest, testes Node e pytest passam, com a ressalva do teste que excedeu o tempo em paralelo, e cada requisito foi conferido com a evidencia acima. O V3 completou um run real em producao, com orcamento liquidado e artefato listavel, mas o documento gerado tinha comandos inventados e nao serve de evidencia de qualidade. Isso nao demonstra operacao continua: a versao atual ainda nao executou nenhum run. Ficam Parciais o RF9 e a regra de revisao antes do merge, e verificados so em parte o custo zero e os segredos.

## Projeto automacao-mcp: Validacao final (tarefa 8) (claude, 2026-12-30)

Escopo: tarefas 1 a 7 do projeto devflow-cloud `automacao-mcp`, conferidas contra os requisitos da SPEC do projeto. Base: main em `6445014`, a versao em producao na hora da validacao. Atualizado no mesmo dia, depois da publicacao dos PRs #276 a #279, #282 e #283.

| Tarefa | PR | Implementou | Revisou |
|---|---|---|---|
| 1 Schema de espera e tentativas | #256 | codex | claude |
| 2 Fallback por cota | #261 | claude | codex (3 rodadas) |
| 3 Retomada pelo cron | #269 | codex | claude (2 rodadas) |
| 4 Deploy com correcao automatica | #268 | claude | codex (2 rodadas) |
| 5 Executor local | #272 | claude | codex (5 rodadas) |
| 6 Regras globais | #257, #270 | codex e claude | claude e codex |
| 7 Guia do fluxo | #276 | claude, a partir do rascunho do antigravity (#275) | codex (2 rodadas) |

Na tarefa 6, o #257 entregou os modelos de regras e o #270, posterior a aprovacao dela, fechou lacunas do texto. Os PRs das tarefas 1 a 6 foram mergeados pelo workflow e publicados. O #276, com o guia, foi publicado depois, com autorizacao do operador; o #275 foi fechado sem merge.

### Verificacao executada
Execucao local em 2026-12-30, sobre `6445014`, com as suites em paralelo:

| Verificacao | Resultado |
|---|---|
| Vitest, em duas partes | 59 arquivos, 1585 de 1585 testes |
| Testes Node do `npm test` | 20 de 20 |
| Typecheck da raiz | passou |
| `runner:check` (tipos e testes do executor) | 51 de 51 |
| pytest do `mcp-auto-sync` | 222 passaram, 24 pulados por falta de PostgreSQL |
| `wrangler deploy --dry-run` | passou |
| `npm audit` | 1 alerta baixo (`hono`, ja registrado na secao anterior) |

O CI nao roda o pytest do `mcp-auto-sync`, entao os 24 testes pulados nao tem resultado nesta validacao.

### Producao
Consulta so de leitura em 2026-12-30:
- O deploy do `6445014` ([run 52526959916](https://github.com/Lucasltx1/mandeta-devflow-mcp/actions/runs/52526959916)) terminou com sucesso, e a tag `deployed/production` aponta para ele.
- O webhook do repositorio envia `workflow_run`. As 53 entregas desse evento entre as 60 mais recentes receberam 202.
- `npm run runner -- PROJETO --check` contra producao, feito na tarefa 5: credencial, CLI e habilitacao de claude, codex e copilot conferidas.

### Requisitos
| Requisito | Situacao | Evidencia e lacuna |
|---|---|---|
| RF1 Zero operador | **Parcial** | Aprovacao, merge e deploy sao automaticos com o PR fora do draft. Tirar do draft continua com o operador, por regra dele. O executor nao aciona o revisor: nas duas tarefas reais do RF3, o Codex foi chamado a mao. Projeto nao tem estado de encerramento. O merge e do workflow do GitHub, nao do Worker. |
| RF2 Cota e espera | Atendido no codigo | `tests/quota-router.test.ts` e `tests/agent-wakeup.test.ts`. Tarefa com PR espera a familia dona. A retomada pelo cron nao foi observada em producao. |
| RF3 Executor local | **Parcial** | 51 testes e `--check` real para Claude, Codex e Copilot. **Primeira tarefa real, com o CLI do Claude, em 2026-12-30:** projeto `automacao-mcp-executor`, criada sem responsavel, distribuida pela fila e entregue em `REVIEW` em cerca de 70 segundos, em uma execucao, com o #278 em draft. O codex aprovou e o #278 foi publicado (`0796eda`). Foi uma mudanca de uma linha de documentacao. **Primeira mudanca de codigo, no mesmo dia:** projeto `automacao-mcp-limite-revisao`, tambem criada sem responsavel e entregue pelo Claude em 3 min 20 s, em uma execucao (#282: 84 linhas a mais e 9 a menos, em tres arquivos, com quatro cenarios de teste). O codex aprovou na primeira rodada e o #282 foi publicado (`1910386`). O executor nao roda os testes: eles rodaram no CI e em uma conferencia a parte. Codex e Copilot ainda nao entregaram uma tarefa real pelo executor. Hermes: o executor aceita um adaptador em `DEVFLOW_HERMES_EXECUTOR` (nome montado por `envPrefix` e lido por `buildLaunch` em `mcp-auto-sync/src/clis.ts`; caso em `mcp-auto-sync/src/clis.test.ts`), mas o projeto nao traz esse adaptador, e nenhum foi testado com o Hermes real. |
| RF4 Merge, deploy e correcao | Atendido no codigo | `tests/deploy-failures.test.ts` e merges reais dos PRs acima. Nenhum deploy falhou desde a entrega, entao a tarefa de correcao nunca foi criada em producao. |
| RF5 Regra global | **Parcial** | Modelos e regras aplicadas para Claude Code, Codex e Antigravity. Faltam Copilot e Hermes. |
| RNF1 Plano gratuito | Verificado em parte | Sem servico novo; a retomada usa um cron que ja existia. Consumo da conta nao medido. |
| RNF2 Maximo de 3 tentativas | Atendido no codigo | Deploy: limite aplicado no banco. Revisao: desde o #282, a terceira devolucao deixa a tarefa em `BLOCKED`, decidido no proprio `UPDATE` (`MAX_REVIEW_ROUNDS` em `src/services/review.ts`, casos em `tests/review.test.ts`), e o operador libera com `update_task(reset=true)`; a SPEC descreve a regra (#283). O bloqueio ainda nao ocorreu em uma tarefa real. A regra dos agentes, mais restrita, manda parar na segunda devolucao. Antes do limite, a tarefa 5 teve 5 rodadas, com autorizacao do usuario. |
| RNF3 Locks e branches | Atendido | O formato e `<familia>/<projeto>-<numero>`, nao `task/<id>`. `src/mcp/agent-guards.ts` recusa outra branch. |

### Seguranca
- Nenhum padrao de credencial nos arquivos do projeto nem no guia. So arquivos `.env.example` sao versionados.
- `POST /api/agents/:id/quota-exhausted`: autenticado, corpo validado e limitado; credencial de agente informa so a propria familia e a de leitura e recusada.
- O texto de erro do provedor nao e gravado; fica so a categoria. Mensagem de commit e log de deploy nao entram na tarefa de correcao.
- O executor nao registra a saida do CLI. Claude, Codex e Copilot rodam sem terminal nem arquivos locais. Adaptadores proprios nao tem esse isolamento.
- `hono`: o alerta trata dos adaptadores de AWS Lambda, e nenhum codigo de `src/` importa `hono`.

### Continua aberto
1. Executar pelo executor local uma tarefa real com Codex e outra com Copilot.
2. O teste "hides a large run at once", de `tests/v3-artifacts.test.ts`, estourou uma vez o limite de 5 s no CI e atrasou o merge do #282; na repeticao, deu certo. Se voltar a ocorrer, rever o tempo limite dele.
3. Regras globais para Copilot e Hermes, e adaptador do Hermes para o executor local.
4. A coluna `tasks.retry_count`, criada na tarefa 1, nao e usada por nenhum codigo.
5. Atualizar `hono` para 4.13.26 ou superior.
6. Rodar o pytest do `mcp-auto-sync` no CI, com PostgreSQL.
7. O computador com o executor precisa ficar ligado; sem ele, as tarefas esperam na fila.

Conclusao: todas as suites executadas passam e o que foi entregue nas tarefas 1 a 7 esta em producao. O executor local ja levou duas tarefas da fila ao PR com um CLI real, uma delas de codigo. O fluxo nao e totalmente autonomo: RF1, RF3 e RF5 ficam Parciais, RNF1 foi verificado em parte, e a troca de agente por cota, a retomada pelo cron, a correcao de deploy e o bloqueio na terceira devolucao ainda nao foram vistos em producao.
