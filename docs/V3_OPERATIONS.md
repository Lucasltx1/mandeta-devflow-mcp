# Guia de Operação do V3 em Produção

Este guia descreve os passos do operador para configurar, ativar, testar, monitorar, desligar e recuperar o fluxo V3 em produção (Cloudflare Worker + orchestrator no Render + Supabase).

> **Segurança**: nunca registre valores reais de segredos ou tokens em arquivos versionados, PRs ou logs. Este documento cita apenas os **nomes** das variáveis e onde cadastrá-las.

---

## 1. Conferir e cadastrar `V3_ROUTING_CONFIG`

O binding `V3_ROUTING_CONFIG` define as concessões por família (`agentGrants`), políticas (`policy`), orçamento total (`remainingBudget`) e estimativas (`estimates`) de cada projeto.

- **Onde cadastrar**: em `vars` no arquivo `wrangler.jsonc` (publicado pelo deploy em `.github/workflows/deploy.yml`). Não crie uma variável ou segredo com o mesmo nome no painel da Cloudflare.
- **Detalhes do schema**: veja [`docs/V3_ROUTING_CONFIG.md`](V3_ROUTING_CONFIG.md) e [`src/mcp/access.ts`](../src/mcp/access.ts).
- **Requisitos mínimos para `start_run`**:
  - Capacidade `text-generation` na concessão da família e no projeto.
  - Uma entrada em `estimates` para o `agentId` usado.
  - Política com pelo menos `52160` tokens (`maxTokensPerRun`) e `1276` milionésimos de dólar (`maxCostUsdMicrosPerRun`) por run, além de saldo suficiente em `remainingBudget`.

---

## 2. URL e tokens entre Worker e Render

A comunicação entre o Cloudflare Worker e o orchestrator no Render é autenticada nos dois sentidos com tokens distintos (mínimo de 32 caracteres cada, definidos em `src/env.ts`):

1. **Worker → Render**:
   - `ORCHESTRATOR_URL`: variável de texto em `wrangler.jsonc` (`vars`) com a URL base do serviço no Render.
   - `ORCHESTRATOR_AUTH_TOKEN`: segredo cadastrado no Worker via `npx wrangler secret put ORCHESTRATOR_AUTH_TOKEN` e com o mesmo valor nas variáveis de ambiente do serviço no Render (`src/services/run-delivery.ts`, `src/services/orchestrator-client.ts`). Deve ser diferente de qualquer outro token do Worker.
2. **Render → Worker**:
   - `V3_ORCHESTRATOR_TOKEN`: segredo cadastrado no Worker via `npx wrangler secret put V3_ORCHESTRATOR_TOKEN` e configurado também no Render. É usado exclusivamente pelo orchestrator para chamar as rotas `/v3/orchestrator/*` no Worker (`src/env.ts`).

---

## 3. Registrar agente, modelo e provedor no registry V3

Com credencial de operador, chame a ferramenta MCP `register_v3_agent` (`src/mcp/server.ts`) para cadastrar ou atualizar o agente V3 do projeto:

- `project_slug`: slug do projeto.
- `agentId`, `runtimeId`, `workerId`, `displayName`, `enabled: true`.
- Para o fluxo de geração de texto (`ADR-006`):
  - `capabilities: ["text-generation"]`
  - `providerId: "workers-ai"`
  - `modelId: "granite-4.0-h-micro"`
- Para atualizar um agente já existente, informe `expected_revision` (revisão atual).

---

## 4. Ligar o fluxo V3

O início de novos runs V3 é controlado pela variável `V3_RUNS_ENABLED` (`src/env.ts`):

- Defina `V3_RUNS_ENABLED = "true"` em `wrangler.jsonc` (`vars`) e faça o deploy (via PR para `main`).
- Qualquer valor diferente de `"true"` (ou ausência da variável) impede a criação de novos runs em `start_run`.

---

## 5. Fazer um run de teste e conferir run, artefato e orçamento

1. **Iniciar o run**: chame `start_run` (`src/mcp/server.ts`) informando `version: 3`, `runId`, `requestId`, `taskId` (número da tarefa no DevFlow), `agentId`, `runtimeId`, `workerId` e `project_slug` (para operador).
   - Repetir a chamada com o mesmo `requestId` é idempotente e retorna o mesmo run.
2. **Acompanhar o status**: chame `run_status` com `version: 3`, `runId`, `requestId` e `project_slug`. Os estados possíveis são `queued`, `running`, `checkpointed`, `succeeded`, `failed` ou `cancelled`.
3. **Conferir o artefato gerado**: chame `collect_artifacts` com `version: 3`, `runId`, `requestId`, `project_slug` e opcionalmente `artifactId: "output"` (retorna apenas os metadados, sem expor o conteúdo).
4. **Conferir o orçamento**: chame `route_agent` com `project_slug` e `required_capabilities: ["text-generation"]` para verificar se o projeto ainda tem saldo disponível (`status: "selected"` vs `"no_route"`).

---

## 6. Usar o kill switch e desligar o fluxo

- **Kill switch por projeto (imediato via `V3_ROUTING_CONFIG`)**:
  - Em `V3_ROUTING_CONFIG`, defina `projects.<slug>.policy.killSwitchEnabled = true`.
  - Isso bloqueia novos roteamentos (`route_agent` retorna `status: "blocked"`, `reason: "kill_switch_enabled"` em `src/mcp/server.ts`) e impede novos `start_run` no projeto, sem abortar runs já iniciados.
- **Desligar o fluxo V3 globalmente**:
  - Remova `V3_RUNS_ENABLED` ou altere para `"false"` em `wrangler.jsonc` (`vars`) e publique via PR.
  - Para cancelar um run específico em andamento, use `cancel_run`.

---

## 7. Recuperação de incidentes

### Supabase pausado
- **Sintoma**: a vigilância diária do orchestrator ou a entrega de runs falha; avisos aparecem em `list_operator_actions` (`notices`).
- **Ação**: reative o projeto no painel do Supabase. Após o banco voltar, novos runs e a retomada pelo Cron Trigger voltam a operar normalmente.

### Render dormindo (plano Free)
- **Sintoma**: `start_run` responde rápido, mas a entrega inicial pode atingir o timeout de `START_DELIVERY_TIMEOUT_MS` (`25_000` ms em `src/services/run-delivery.ts`) enquanto o serviço acorda (~1 minuto).
- **Ação**: nenhuma ação manual é necessária se o run ficou em `queued`. O Cron Trigger do Worker reenvia runs pendentes com timeout estendido (`SWEEP_DELIVERY_TIMEOUT_MS = 90_000` ms).

### Orçamento esgotado
- **Sintoma**: `route_agent` retorna `status: "no_route"` ou `start_run` recusa por falta de saldo (`remainingBudget` descontado em `v3_budget_runs`).
- **Ação**: aumente `projects.<slug>.remainingBudget` (`tokens` e/ou `costUsdMicros`) em `V3_ROUTING_CONFIG` no `wrangler.jsonc` via PR. O saldo não se renova automaticamente.

### Cota de artefatos cheia
- **Sintoma**: gravações de artefatos falham com erro `conflict` e `reason: "quota_exceeded"` (limite global `MAX_ARTIFACT_STORAGE_BYTES` = `9_000_000_000` bytes em `src/services/artifacts.ts`).
- **Ação**:
  1. Use `manage_artifacts` (operador) com `action: "release"` para liberar versões aposentadas de um run.
  2. Se necessário, remova artefatos antigos com `action: "delete_artifact"` (exige `artifact_id` e `confirm: true`) ou runs inteiros com `action: "delete_run"` (exige `confirm: true`).
  3. O cron horário também executa `release` e `reconcile` automaticamente; para expiração automática por idade, configure `V3_ARTIFACT_RETENTION_DAYS` em `wrangler.jsonc`.
