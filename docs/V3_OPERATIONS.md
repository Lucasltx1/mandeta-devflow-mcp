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
   - `ORCHESTRATOR_URL`: já está em `wrangler.jsonc` (`vars`); deve conter **apenas a origem `https://...`**, sem caminho.
   - `ORCHESTRATOR_AUTH_TOKEN`: segredo cadastrado no Worker via `npx wrangler secret put ORCHESTRATOR_AUTH_TOKEN` e com o mesmo valor nas variáveis de ambiente do serviço no Render (`src/services/run-delivery.ts`, `src/services/orchestrator-client.ts`). Deve ser diferente de qualquer outro token do Worker.
2. **Render → Worker**:
   - `V3_ORCHESTRATOR_TOKEN`: segredo cadastrado no Worker via `npx wrangler secret put V3_ORCHESTRATOR_TOKEN` e configurado também no Render. É usado exclusivamente pelo orchestrator para chamar as rotas `/v3/orchestrator/*` no Worker (`src/env.ts`).
   - `V3_WORKER_URL`: variável no Render (já definida em `render.yaml`); sem ela o serviço responde `503` com `not_configured`.

---

## 3. Registrar agente, modelo e provedor no registry V3

Com credencial de operador, chame a ferramenta MCP `register_v3_agent` (`src/mcp/server.ts`) para cadastrar ou atualizar o agente V3 do projeto (atualmente `writer` em `mandeta-devflow-v3-operation`):

- `project_slug`: slug do projeto.
- `agentId`, `runtimeId`, `workerId`, `displayName`, `enabled: true`.
- Para o fluxo de geração de texto (`ADR-006`):
  - `capabilities: ["text-generation"]`
  - `providerId: "workers-ai"`
  - `modelId: "granite-4.0-h-micro"`
- Para atualizar um agente já existente, informe `expected_revision` (revisão atual) e **envie todos os campos** (a atualização substitui o registro inteiro).

---

## 4. Ligar o fluxo V3

O início de novos runs V3 é controlado pela variável `V3_RUNS_ENABLED` (`src/env.ts`), já presente em `wrangler.jsonc`:

- Defina `V3_RUNS_ENABLED = "true"` em `wrangler.jsonc` (`vars`) e faça o deploy (via PR para `main`).
- Qualquer valor diferente de `"true"` (ou ausência da variável) impede a criação de novos runs em `start_run`.

---

## 5. Fazer um run de teste e conferir run, artefato e orçamento

Limites operacionais: `runId` tem até 64 caracteres, `taskId` é texto (por exemplo, `"9"`), e há no máximo **1 run ativo por projeto** e **10 runs por dia (UTC)** no total.

1. **Iniciar o run**: chame `start_run` (`src/mcp/server.ts`). Exemplo:
   ```json
   {
     "version": 3,
     "project_slug": "mandeta-devflow-v3-operation",
     "runId": "teste-v3-001",
     "requestId": "req-teste-v3-001",
     "taskId": "9",
     "agentId": "writer",
     "runtimeId": "cloudflare-workers",
     "workerId": "mandeta-devflow-mcp"
   }
   ```
   `agentId`, `runtimeId` e `workerId` devem ser os do agente registrado: use os que `route_agent` devolve com `required_capabilities: ["text-generation"]`. Se `runtimeId` ou `workerId` não forem os do agente, `start_run` responde `invalid_input`.

   Repetir a chamada com o mesmo `requestId` é idempotente e retorna o mesmo run.
2. **Acompanhar o status**: chame `run_status` com `version: 3`, `runId`, `requestId` e `project_slug`. Os estados possíveis são `queued`, `running`, `checkpointed`, `succeeded`, `failed` ou `cancelled`.
   - `run_status` devolve apenas o estado, sem o motivo da falha. Para ver o motivo de um `failed`, consulte `v3_runs.failure_code` no D1 ou o log `v3.run.finished`.
3. **Conferir o artefato gerado**: chame `collect_artifacts` com `version: 3`, `runId`, `requestId`, `project_slug` e opcionalmente `artifactId: "output"` (retorna apenas os metadados, sem expor o conteúdo).
4. **Conferir o gasto e o orçamento**:
   - Para conferir o gasto real do teste, veja `spentTokens` e `spentCostUsdMicros` no log `v3.run.finished`.
   - `route_agent` compara o saldo com a estimativa configurada (`estimates`), não com a reserva do run (`52.160` tokens e `1.276` milionésimos de dólar). Se a estimativa for menor que a reserva, `route_agent` pode responder `selected` e o `start_run` ainda falhar.

---

## 6. Usar o kill switch e desligar o fluxo

- **Kill switch por projeto (via `V3_ROUTING_CONFIG`)**:
  - Em `V3_ROUTING_CONFIG` no `wrangler.jsonc`, defina `projects.<slug>.policy.killSwitchEnabled = true`. A mudança **não é imediata**: só passa a valer após PR, CI e deploy.
  - Isso bloqueia novos roteamentos (`route_agent` retorna `status: "blocked"`, `reason: "kill_switch_enabled"` em `src/mcp/server.ts`) e impede novos `start_run` no projeto, sem abortar runs já iniciados.
- **Desligar o fluxo V3**:
  - Altere `V3_RUNS_ENABLED` para `"false"` (ou remova) em `wrangler.jsonc` (`vars`) e publique via PR.
  - **Parada total**: apague o segredo `V3_ORCHESTRATOR_TOKEN` do Worker (`npx wrangler secret delete V3_ORCHESTRATOR_TOKEN`). Sem ele, nenhuma etapa em andamento consegue avançar no Worker, e o cron encerra os runs em até 2 horas e meia após a admissão (`README.md`, `ADR-006`).
  - Para cancelar um run específico, use `cancel_run`. O cancelamento **não interrompe** uma geração em andamento: passa a valer quando a etapa atual terminar.

---

## 7. Recuperação de incidentes

### Supabase pausado
- **Sintoma**: a vigilância diária do orchestrator ou a entrega de runs falha; avisos aparecem em `list_operator_actions` (`notices`) — veja [`infra/README.md`](../infra/README.md) para detalhes de cada aviso.
- **Ação**: reative o projeto no painel do Supabase. Como o orchestrator abre o banco ao subir e falha se ele estiver pausado, **reinicie o serviço no Render** depois que o banco voltar (`infra/README.md`, seção "Supabase").
- **Prazo**: a retomada tem prazo de 2 horas após a admissão (`RUN_DEADLINE_MS` em `src/services/runs.ts`). Passado esse prazo, o run termina em `failed` com `deadline_exceeded` e é preciso iniciar outro com `runId` e `requestId` novos.

### Render dormindo (plano Free)
- **Sintoma**: `start_run` responde rápido, mas a entrega inicial pode atingir o timeout de `START_DELIVERY_TIMEOUT_MS` (`25_000` ms em `src/services/run-delivery.ts`) enquanto o serviço acorda (~1 minuto).
- **Ação**: nenhuma ação manual é necessária se o run ficou em `queued`. O Cron Trigger do Worker reenvia runs parados há mais de 5 minutos nos minutos **7 e 37 de cada hora**, com timeout estendido (`SWEEP_DELIVERY_TIMEOUT_MS = 90_000` ms).

### Orçamento esgotado
- **Sintoma**: a falta de saldo aparece de duas formas (`src/services/runs.ts`, `requireRoute` e `admitRun`): erro `conflict` com `reason: "no_route"`, ou um run que termina em `failed` com `budget_exceeded` (`no_route` também ocorre por outros motivos, como agente desativado ou sem estimativa).
- **Ação**: aumente `projects.<slug>.remainingBudget` (`tokens` e/ou `costUsdMicros`) em `V3_ROUTING_CONFIG` no `wrangler.jsonc` via PR. O saldo não se renova automaticamente.

### Cota de artefatos cheia
- **Sintoma**: o `conflict` com `quota_exceeded` é interno; para o operador, o run termina em `failed` com `failure_code = "artifact_quota_exceeded"` (`src/services/run-steps.ts:211-212`, limite global `MAX_ARTIFACT_STORAGE_BYTES` = `9_000_000_000` bytes em `src/services/artifacts.ts`).
- **Ação**:
  1. Use `manage_artifacts` (operador) com `action: "release"` para liberar versões aposentadas de um run.
  2. Se necessário, exclua artefatos antigos com `action: "delete_artifact"` (exige `artifact_id` e `confirm: true`) ou runs inteiros com `action: "delete_run"` (exige `confirm: true`). **A exclusão não tem volta.**
  3. **Regra de continuação**: se `delete_artifact` ou `delete_run` devolver `more: true` ou o erro `release_unconfirmed`, continue com `action: "release"` e **nunca repita a exclusão** (repetir apaga também o que foi gravado depois; `src/mcp/server.ts`, `README.md`).
  4. O cron horário também executa `release` e `reconcile` automaticamente. A variável `V3_ARTIFACT_RETENTION_DAYS` (1 a 3650 dias) vem desligada por padrão porque **exclui artefatos ativos de todos os projetos, sem volta** (`docs/adr/ADR-007-artifact-retention.md`, `src/services/artifact-maintenance.ts`).
