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
