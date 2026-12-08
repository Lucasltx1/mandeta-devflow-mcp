# PLAN - extensao-mcp

Gerado a partir de tasks.json. Para alterar, use update_task ou edite tasks.json.

## 1. Setup Worker, D1 e schema inicial  [pending] -> codex  (build)
Inicializar projeto Cloudflare Worker em TypeScript, configurar wrangler.jsonc com D1 e KV e criar migrations/0001_init.sql com tabelas agents, tasks e routing_logs.
Arquivos: wrangler.jsonc, package.json, tsconfig.json, migrations/0001_init.sql
Criterios de aceitacao:
- wrangler.jsonc configurado com bindings D1 e KV
- schema.sql aplicado localmente sem erros
Verificar: npx wrangler d1 migrations apply extensao-mcp-db --local
Depende de: nada

## 2. API de agentes e healthcheck  [pending] -> codex  (build)
Implementar entrypoint do Worker com roteamento HTTP, GET /health, GET /agents e POST /agents para cadastro e atualização de cotas.
Arquivos: src/index.ts, src/routes/agents.ts, src/types.ts
Criterios de aceitacao:
- GET /health retorna 200
- GET/POST /agents persistem e listam agentes no D1 com validação básica
Verificar: npx wrangler dev --test-scheduled & curl http://localhost:8787/health
Depende de: 1

## 3. Motor de roteamento e revisão cruzada  [pending] -> claude | revisao: codex  (build)
Justificativa: lógica de negócio sutil com cálculo de score, controle de concorrência de cota em KV/D1 e garantia de revisão cruzada entre famílias. Implementar motor de roteamento e adaptador para agentes externos (ex: copilot).
Arquivos: src/services/router.ts, src/routes/route.ts
Criterios de aceitacao:
- POST /route escolhe agente por especialidade, peso e menor uso relativo de cota
- Bloqueia revisão da mesma família
Verificar: npm test -- router
Depende de: 2

## 4. Webhooks GitHub e endpoints de tarefas  [pending] -> codex  (build)
Implementar POST /webhooks/github com verificação HMAC, POST /tasks/:id/complete e GET /dashboard/data para o painel.
Arquivos: src/routes/webhooks.ts, src/routes/tasks.ts, src/routes/dashboard.ts
Criterios de aceitacao:
- Webhooks do GitHub validam assinatura HMAC-SHA256 e atualizam status da tarefa/revisor no D1
- GET /dashboard/data retorna resumo agregado
Verificar: npx tsc --noEmit
Depende de: 3

## 5. Painel de monitoramento do roteador  [pending] -> antigravity | revisao: codex  (ui)
Criar interface web estática responsiva (HTML/CSS/JS) consumindo GET /dashboard/data com os 3 blocos e estados previstos na SPEC.
Arquivos: public/index.html, public/styles.css, public/app.js
Criterios de aceitacao:
- Painel exibe cards de agentes com barra de cota, tabela de fila/revisões e log de decisões
- Suporta loading skeleton e alerta >=90% cota
Verificar: Abrir public/index.html ou servir via wrangler dev e validar estados vazio, carregando e alerta de cota
Depende de: 4

## 6. Suíte de testes do roteador e webhooks  [pending] -> claude | revisao: codex  (test)
Criar suíte de testes automatizados com Vitest cobrindo score de roteamento, esgotamento de cota, revisão cruzada obrigatória e webhook HMAC.
Arquivos: tests/router.test.ts, tests/webhooks.test.ts
Criterios de aceitacao:
- Todos os testes unitários e de integração do motor de roteamento, revisão cruzada e validação HMAC passam no Vitest
Verificar: npm test
Depende de: 3, 4

## 7. Validacao final  [pending] -> claude | revisao: codex  (test)
Validacao final: rodar suíte completa de testes, conferir cada requisito da SPEC, revisar segurança (HMAC, Bearer token, sem secrets) e fechar docs/REPORT.md.
Arquivos: docs/REPORT.md
Criterios de aceitacao:
- Suíte completa passa, todos os requisitos da SPEC conferidos, segurança validada e docs/REPORT.md fechado
Verificar: npm test && npx tsc --noEmit
Depende de: 1, 2, 3, 4, 5, 6

## 8. Validacao final  [pending] -> claude  (final)
Revisao final do projeto inteiro pelo claude: testes completos, aderencia a SPEC, seguranca.
Criterios de aceitacao:
- Suite de testes completa executada e passando (ou falhas corrigidas e relatadas)
- Cada requisito funcional da SPEC conferido contra o codigo; lacunas corrigidas ou listadas
- Checagem de seguranca: segredos, validacao de entrada, SQL/XSS, permissoes
- docs/REPORT.md encerra com resumo: o que foi feito, o que falta, riscos
Verificar: rodar todos os testes e subir a aplicacao
Depende de: 1, 2, 3, 4, 5, 6, 7
