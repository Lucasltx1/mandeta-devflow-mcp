# PLAN - extensao-mcp

Gerado a partir de tasks.json. Para alterar, use update_task ou edite tasks.json.

## 1. Setup Worker, D1 e schema inicial  [complete] -> codex  (build)
Inicializar projeto Cloudflare Worker em TypeScript, configurar wrangler.jsonc com D1 e KV e criar migrations/0001_init.sql com tabelas agents, tasks e routing_logs.
Arquivos: wrangler.jsonc, package.json, tsconfig.json, migrations/0001_init.sql
Criterios de aceitacao:
- wrangler.jsonc configurado com bindings D1 e KV
- schema.sql aplicado localmente sem erros
Verificar: npx wrangler d1 migrations apply extensao-mcp-db --local
Depende de: nada

## 2. API de agentes e healthcheck  [complete] -> codex  (build)
Implementar entrypoint do Worker com roteamento HTTP, GET /health, GET /agents e POST /agents para cadastro e atualização de cotas.
Arquivos: src/index.ts, src/routes/agents.ts, src/types.ts
Criterios de aceitacao:
- GET /health retorna 200
- GET/POST /agents persistem e listam agentes no D1 com validação básica
Verificar: npx wrangler dev --test-scheduled & curl http://localhost:8787/health
Depende de: 1

## 3. Motor de roteamento e revisão cruzada  [complete] -> claude | revisao: codex  (build)
Justificativa: lógica de negócio sutil com cálculo de score, controle de concorrência de cota em KV/D1 e garantia de revisão cruzada entre famílias. Implementar motor de roteamento e adaptador para agentes externos (ex: copilot).
Arquivos: src/services/router.ts, src/routes/route.ts
Criterios de aceitacao:
- POST /route escolhe agente por especialidade, peso e menor uso relativo de cota
- Bloqueia revisão da mesma família
Verificar: npm test -- router
Depende de: 2

## 4. Webhooks GitHub e endpoints de tarefas  [complete] -> codex  (build)
Implementar POST /webhooks/github com verificação HMAC, POST /tasks/:id/complete e GET /dashboard/data para o painel.
Arquivos: src/routes/webhooks.ts, src/routes/tasks.ts, src/routes/dashboard.ts
Criterios de aceitacao:
- Webhooks do GitHub validam assinatura HMAC-SHA256 e atualizam status da tarefa/revisor no D1
- GET /dashboard/data retorna resumo agregado
Verificar: npx tsc --noEmit
Depende de: 3

## 5. Painel de monitoramento do roteador  [complete] -> antigravity | revisao: codex  (ui)
Criar interface web estática responsiva (HTML/CSS/JS) consumindo GET /dashboard/data com os 3 blocos e estados previstos na SPEC.
Arquivos: public/index.html, public/styles.css, public/app.js
Criterios de aceitacao:
- Painel exibe cards de agentes com barra de cota, tabela de fila/revisões e log de decisões
- Suporta loading skeleton e alerta >=90% cota
Verificar: Abrir public/index.html ou servir via wrangler dev e validar estados vazio, carregando e alerta de cota
Depende de: 4

## 6. Suíte de testes do roteador e webhooks  [complete] -> claude | revisao: codex  (test)
Criar suíte de testes automatizados com Vitest cobrindo score de roteamento, esgotamento de cota, revisão cruzada obrigatória e webhook HMAC.
Arquivos: tests/router.test.ts, tests/webhooks.test.ts
Criterios de aceitacao:
- Todos os testes unitários e de integração do motor de roteamento, revisão cruzada e validação HMAC passam no Vitest
Verificar: npm test
Depende de: 3, 4

## 7. Validacao final  [complete] -> claude | revisao: codex  (test)
Validacao final: rodar suíte completa de testes, conferir cada requisito da SPEC, revisar segurança (HMAC, Bearer token, sem secrets) e fechar docs/REPORT.md.
Arquivos: docs/REPORT.md
Criterios de aceitacao:
- Suíte completa passa, todos os requisitos da SPEC conferidos, segurança validada e docs/REPORT.md fechado
Verificar: npm test && npx tsc --noEmit
Depende de: 1, 2, 3, 4, 5, 6

## 8. Reset diario de cota (lacuna 1 do REPORT)  [complete] -> codex  (build)
Hoje used_quota so cresce (src/routes/route.ts, src/routes/tasks.ts) e o KV STATE (wrangler.jsonc) nao e usado: um agente esgotado nunca volta sem intervencao manual. Implementar reset diario como a SPEC preve (reset via KV + D1): Cron Trigger diario no wrangler.jsonc com handler scheduled em src/index.ts que zera used_quota no D1 e grava o periodo atual (data UTC) no KV; e, no caminho de POST /route e da atribuicao de revisor, se o periodo gravado no KV for anterior ao dia corrente, fazer o reset antes de selecionar (cobre cron atrasado). O reset deve ser idempotente e seguro com requisicoes concorrentes (UPDATE condicional por periodo, sem zerar duas vezes nem perder reservas do dia novo).
Arquivos: src/index.ts, src/services/quota.ts, src/routes/route.ts, src/routes/tasks.ts, wrangler.jsonc, tests/quota.test.ts
Criterios de aceitacao:
- Handler scheduled zera used_quota de todos os agentes e grava o periodo no KV; cron diario configurado no wrangler.jsonc
- POST /route e a atribuicao de revisor fazem o reset sob demanda quando o periodo no KV e de um dia anterior
- Reset idempotente: duas chamadas no mesmo dia nao zeram reservas feitas entre elas
- Testes de sucesso, de dia novo, de repeticao no mesmo dia e de KV vazio; npm test e npx tsc --noEmit passam
- docs/REPORT.md: lacuna 1 marcada como resolvida
Verificar: npm test && npx tsc --noEmit && npx wrangler deploy --dry-run
Depende de: 7

## 9. Bloquear troca de familia com tarefas em andamento (lacuna 4)  [complete] -> claude | revisao: codex  (build)
POST /agents (upsert em src/routes/agents.ts:51) aceita trocar a family de um agente que e implementador ou revisor de tarefa em assigned, review_pending ou in_review; o par fica da mesma familia e a revisao cruzada deixa de valer (src/routes/tasks.ts:30 mantem a revisao iniciada). Recusar com 409 a troca de familia enquanto o agente tiver tarefas em andamento, de forma atomica (a checagem e a escrita no mesmo comando, sem janela entre SELECT e UPDATE). Cadastro novo e upsert sem troca de familia continuam funcionando.
Arquivos: src/routes/agents.ts, tests/agents.test.ts
Criterios de aceitacao:
- Troca de familia de implementador ou revisor com tarefa assigned, review_pending ou in_review responde 409 e nao altera o agente
- Troca de familia sem tarefas em andamento (ou so com tarefas concluidas) continua permitida
- Checagem atomica no proprio comando de escrita, coberta por teste no D1 fake
- npm test e npx tsc --noEmit passam; docs/REPORT.md: lacuna 4 marcada como resolvida
Verificar: npm test && npx tsc --noEmit
Depende de: 7

## 10. Saida de in_review: aprovar ou rejeitar a revisao (lacuna 6)  [complete] -> codex  (build)
Nenhum codigo tira uma tarefa de in_review (src/routes/tasks.ts:54 so leva a review_pending/in_review) e nao ha status final. Criar POST /tasks/:id/review (Bearer ADMIN_TOKEN, mesmo padrao de src/routes/tasks.ts) com corpo { reviewer_id, verdict: 'approved' | 'changes_requested', note? }. approved leva a tarefa a 'done'; changes_requested devolve a 'assigned' ao mesmo implementador e limpa reviewer_id, para que a conclusao seguinte (POST /tasks/:id/complete ou webhook) atribua revisor de novo pela regra de outra familia. A transicao deve ser um UPDATE condicional (WHERE status = 'in_review' AND reviewer_id = ?), sem janela entre checagem e escrita; reviewer_id diferente do registrado ou tarefa fora de in_review responde 409; tarefa inexistente 404; corpo invalido 400. Registrar a decisao em routing_logs (ou tabela propria via migration nova) com o veredito. A guarda de troca de familia (src/routes/agents.ts) ja trata 'done' como liberado; o painel ja lista so tarefas em andamento.
Arquivos: src/routes/tasks.ts, src/index.ts, tests/task-review.test.ts, public/app.js
Criterios de aceitacao:
- approved leva in_review a done; changes_requested leva a assigned com reviewer_id nulo; ambos so pelo revisor registrado
- 409 para revisor diferente ou tarefa fora de in_review, 404 para tarefa inexistente, 400 para corpo invalido, 401 sem Bearer
- Transicao atomica por UPDATE condicional, coberta por teste de corrida no D1 fake (dois vereditos simultaneos: so um vale)
- Depois de changes_requested, nova conclusao atribui revisor de outra familia de novo; depois de done, a familia do agente pode trocar
- npm test e npx tsc --noEmit passam; docs/REPORT.md: lacuna 6 marcada como resolvida
Verificar: npm test && npx tsc --noEmit
Depende de: 9

## 11. Historico diario de cota na tabela quotas (lacuna 3)  [complete] -> claude | revisao: codex  (build)
Criar a tabela quotas (migration nova) como historico por agente e dia, conforme docs/SPEC.md (Modelo de dados). Cada debito (reserveQuota em src/routes/route.ts, debito do revisor em src/routes/tasks.ts), cada devolucao (releaseQuota) e o ajuste administrativo de used_quota (POST /agents) atualizam a linha (agent_id, period) na mesma transacao do debito, so quando o debito gravou. A cota viva continua em agents. GET /dashboard/data passa a devolver quota_history (ultimos 7 dias por agente).
Arquivos: migrations/, src/routes/route.ts, src/routes/tasks.ts, src/routes/agents.ts, src/routes/dashboard.ts, tests/quota-history.test.ts
Criterios de aceitacao:
- Tabela quotas criada por migration nova, sem alterar migrations existentes
- Debito, devolucao e ajuste administrativo atualizam quotas na mesma transacao e so quando a operacao principal gravou
- used em quotas fica igual ao used_quota efetivo do dia em agents, inclusive sob corrida (teste)
- GET /dashboard/data devolve quota_history com no maximo 7 dias por agente
- npm test e npx tsc --noEmit passam; docs/REPORT.md: lacuna 3 resolvida
Verificar: npm test && npx tsc --noEmit
Depende de: 10

## 12. Adaptador de agentes externos por webhook assinado (lacuna 2)  [complete] -> codex  (build)
Conforme docs/SPEC.md (Arquitetura): agents ganha dispatch_url (https, validado no POST /agents). Quando POST /route ou a atribuicao de revisor escolhe um agente com dispatch_url, gravar uma entrega em dispatches na mesma transacao da atribuicao. Enviar em seguida (ctx.waitUntil) um POST JSON com a tarefa e o papel (implementer/reviewer), assinado com HMAC-SHA256 do corpo no header X-Extensao-Signature-256 (formato sha256=<hex>) usando o segredo DISPATCH_SECRET. Sucesso 2xx marca delivered; falha agenda retentativa com backoff, processada por um Cron a cada 5 minutos, ate 5 tentativas (depois failed). Sem DISPATCH_SECRET, nada e enviado e as entregas ficam pendentes. Nunca logar o segredo nem o corpo inteiro; limitar o tempo de cada envio.
Arquivos: migrations/, src/services/dispatch.ts, src/routes/agents.ts, src/routes/route.ts, src/routes/tasks.ts, src/index.ts, wrangler.jsonc, tests/dispatch.test.ts
Criterios de aceitacao:
- dispatch_url aceita so https e e validado no POST /agents (400 caso contrario)
- A entrega e gravada na mesma transacao da atribuicao e so se a atribuicao gravou
- POST assinado com HMAC-SHA256 verificavel pelo destino; teste confere a assinatura
- Retentativa por Cron com backoff e limite de 5 tentativas; idempotente se o Cron rodar duas vezes
- Sem DISPATCH_SECRET nao envia; nenhum segredo em log
- npm test, npx tsc --noEmit e wrangler deploy --dry-run passam; docs/REPORT.md: lacuna 2 resolvida
Verificar: npm test && npx tsc --noEmit && npx wrangler deploy --dry-run
Depende de: 11

## 13. devflow-cloud consulta o roteador por Service Binding (lacuna 5)  [complete] -> claude | revisao: codex  (build)
Conforme docs/SPEC.md (Arquitetura): no Worker principal do repositorio mandeta-devflow-mcp (fora desta pasta; branch + PR no monorepo), acrescentar um Service Binding opcional ROUTER para o Worker extensao-mcp e o segredo ROUTER_ADMIN_TOKEN. recommend_agents (src/services/rebalancer.ts) passa a aceitar a sugestao do roteador quando o binding existe: chama POST /route com os metadados da tarefa e devolve implementador e revisor sugeridos junto do ranking atual. Sem binding, ou se o roteador falhar ou demorar, mantem o comportamento atual e registra o motivo. O devflow-cloud segue fonte da verdade.
Arquivos: ../mandeta-devflow-mcp/src/services/rebalancer.ts, ../mandeta-devflow-mcp/src/mcp/server.ts, ../mandeta-devflow-mcp/wrangler.jsonc
Criterios de aceitacao:
- Com ROUTER configurado e router=true, recommend_agents inclui a sugestao do roteador (implementador e revisor de outra familia) em { candidates, router }; sem router=true a resposta continua a lista atual (decisao do operador, 2026-12-10)
- Sem binding, com erro, timeout ou resposta invalida do roteador, o resultado e o ranking atual e o motivo fica registrado
- Nenhuma mudanca no deploy atual sem o binding; testes e typecheck do Worker principal passam
- docs/REPORT.md: lacuna 5 resolvida
Verificar: npm test && npx tsc --noEmit (no Worker principal e nesta pasta)
Depende de: 11

## 14. Revisor sugerido pelo roteador deve ser agente heavy  [complete] -> codex  (build)
O devflow-cloud so aceita revisao de agentes heavy (mandeta-devflow-mcp src/services/review.ts:8), mas o roteador escolhe o revisor so excluindo a familia do implementador: selectReviewer (src/services/router.ts:194) chama selectAgent, cujo filtro isEligible (router.ts:156) aceita agente light quando a tarefa e light. Assim, numa tarefa light implementada por claude ou codex, POST /route (inclusive dry_run, usado por recommend_agents router=true) pode sugerir copilot ou antigravity (max_weight light) como revisor, e o devflow-cloud recusaria essa revisao. O mesmo vale na atribuicao do revisor em src/routes/tasks.ts:49 e na guarda SQL de tasks.ts:67 ((tasks.weight = 'light' OR r.max_weight = 'heavy')). Fazer selectReviewer considerar so agentes com max_weight = 'heavy' (qualquer peso de tarefa), mantendo a regra de outra familia, a reserva de cota e a fila review_pending quando nao houver revisor heavy elegivel. Alinhar a guarda SQL de tasks.ts para exigir r.max_weight = 'heavy'. Atualizar docs/SPEC.md (Requisitos item 3 e Casos de borda) com a regra. Decisao do operador, 2026-12-10.
Arquivos: src/services/router.ts, src/routes/tasks.ts, tests/router.test.ts, tests/task-endpoints.test.ts, docs/SPEC.md
Criterios de aceitacao:
- Tarefa light implementada por agente heavy nunca recebe revisor light (copilot/antigravity) em POST /route, dry_run ou POST /tasks/:id/complete
- Sem revisor heavy de outra familia com cota, a revisao vai para review_pending (sem atribuir light nem a mesma familia)
- A guarda SQL de tasks.ts recusa revisor light tambem em tarefa light
- Implementador continua podendo ser light em tarefa light; testes cobrem tarefa light e heavy, com e sem revisor heavy disponivel
- docs/SPEC.md registra que so agentes heavy revisam
Verificar: npm test && npm run typecheck
Depende de: nada
