# Guia de Operação do V3 em Produção

Este guia descreve os passos do operador para configurar, ativar, testar, monitorar, desligar e recuperar o fluxo V3 em produção (Cloudflare Worker + orchestrator no Render + Supabase).

> **Segurança**: nunca registre valores reais de segredos ou tokens em arquivos versionados, PRs ou logs. Este documento cita apenas os **nomes** das variáveis e onde cadastrá-las.

---

## 1. Conferir e cadastrar `V3_ROUTING_CONFIG`

O binding `V3_ROUTING_CONFIG` define as concessões por família (`agentGrants`), políticas (`policy`), orçamento total (`remainingBudget`) e estimativas (`estimates`) de cada projeto.

- **Onde cadastrar**: em `vars` no arquivo `wrangler.jsonc` (publicado pelo deploy em `.github/workflows/deploy.yml`). Não crie uma variável ou segredo com o mesmo nome no painel da Cloudflare.
- **Detalhes do schema**: veja [`docs/V3_ROUTING_CONFIG.md`](V3_ROUTING_CONFIG.md) e [`src/mcp/access.ts`](../src/mcp/access.ts).
- **Requisitos mínimos para `start_run`**:
  - Capacidade `text-generation` no projeto e, para credenciais de agente, também na concessão da família. O operador não precisa de concessão.
  - Uma entrada em `estimates` para o `agentId` usado.
  - Política com pelo menos `52160` tokens (`maxTokensPerRun`) e `1276` milionésimos de dólar (`maxCostUsdMicrosPerRun`) por run, além de saldo suficiente em `remainingBudget`.

---

## 2. URL e tokens entre Worker e Render

A comunicação entre o Cloudflare Worker e o orchestrator no Render é autenticada nos dois sentidos, com dois segredos diferentes entre si e de todos os outros tokens. Cada um precisa ter 32 caracteres ou mais e usar só `A-Z a-z 0-9 - . _ ~ + /`, com `=` apenas no fim (`orchestrator/app/auth.py`). Para gerar um valor: `python -c "import secrets; print(secrets.token_urlsafe(32))"`.

| Nome | Onde cadastrar | Para que serve |
|---|---|---|
| `ORCHESTRATOR_URL` | Worker, `vars` do `wrangler.jsonc` (já está lá) | Origem `https://...` do serviço no Render, sem caminho (`src/services/orchestrator-client.ts`) |
| `ORCHESTRATOR_AUTH_TOKEN` | Worker (`npx wrangler secret put ORCHESTRATOR_AUTH_TOKEN`) e Render, com o mesmo valor | O Worker entrega o run ao Render |
| `V3_ORCHESTRATOR_TOKEN` | Worker (`npx wrangler secret put V3_ORCHESTRATOR_TOKEN`) e Render, com o mesmo valor | O Render chama `/v3/orchestrator/*` no Worker (`src/run-routes.ts`) |
| `V3_WORKER_URL` | Render (já está em `render.yaml`) | Origem `https://...` do Worker, sem caminho (`orchestrator/app/worker_client.py`) |
| `ORCHESTRATOR_DATABASE_URL` | Render | Conexão com o Supabase; sem ela o serviço não sobe. Como montar: [`infra/README.md`](../infra/README.md) |

Um valor inválido em qualquer variável do Render impede o serviço de subir; o motivo aparece no log de deploy. Sem `V3_WORKER_URL` ou `V3_ORCHESTRATOR_TOKEN`, ele sobe, mas recusa runs com `503` e `not_configured`.

**Conferir antes de continuar:** abra `<ORCHESTRATOR_URL>/health`. A primeira resposta pode levar cerca de 1 minuto. O esperado é `200` com `{"status":"ok"}`. Isso confirma que o serviço subiu, mas não que os tokens são iguais nos dois lados: essa prova é o log `v3.run.delivered` do run de teste (seção 5).

---

## 3. Registrar agente, modelo e provedor no registry V3

Com credencial de operador, chame `register_v3_agent` (`src/mcp/server.ts`). O agente atual é `writer`, em `mandeta-devflow-v3-operation`. O provedor, o modelo, o runtime e o worker que faltarem são criados com os IDs informados:

```json
{
  "project_slug": "mandeta-devflow-v3-operation",
  "agentId": "writer",
  "displayName": "Writer",
  "capabilities": ["text-generation"],
  "runtimeId": "cloudflare-workers",
  "workerId": "mandeta-devflow-mcp",
  "providerId": "workers-ai",
  "modelId": "granite-4.0-h-micro",
  "enabled": true
}
```

- **Agente que já existe:** a chamada acima não muda nada e responde `conflict` com a revisão atual em `revision`. Para atualizar, repita com `expected_revision` igual a esse número e **todos os campos**, porque a atualização substitui o registro inteiro.
- **Conferir a rota:** chame `route_agent`, que não inicia nenhum run:

```json
{
  "project_slug": "mandeta-devflow-v3-operation",
  "required_capabilities": ["text-generation"]
}
```

A resposta deve ter `status: "selected"`, `agentId: "writer"`, `providerId: "workers-ai"` e `modelId: "granite-4.0-h-micro"`. O roteador aceita outros modelos do registro, mas `start_run` os recusa com `model_not_served` (`src/services/runs.ts`). Anote `runtimeId` e `workerId`: eles vão no `start_run`.

---

## 4. Ligar o fluxo V3

O início de novos runs V3 é controlado por `V3_RUNS_ENABLED` (`src/env.ts`), que já está como `"true"` em `vars` do `wrangler.jsonc`:

- Para mudar, abra um PR para `main`; o valor passa a valer depois do deploy.
- Qualquer valor diferente de `"true"`, ou a ausência da variável, impede novos runs: `start_run` responde `conflict` com `reason: "runs_disabled"`.

---

## 5. Fazer um run de teste e conferir run, artefato e orçamento

**Limites** (`src/services/runs.ts`): 1 run ativo por projeto e 10 por dia (UTC) no total. `runId` tem até 64 caracteres. `taskId` é o número, em texto, de uma tarefa que existe no projeto.

1. **Iniciar o run**: chame `start_run` com `runId` e `requestId` **nunca usados**:

   ```json
   {
     "version": 3,
     "project_slug": "mandeta-devflow-v3-operation",
     "runId": "teste-AAAAMMDD-1",
     "requestId": "teste-AAAAMMDD-1-pedido",
     "taskId": "9",
     "agentId": "writer",
     "runtimeId": "cloudflare-workers",
     "workerId": "mandeta-devflow-mcp"
   }
   ```

   Troque `AAAAMMDD-1` pela data e por um número. `agentId`, `runtimeId` e `workerId` devem ser os que `route_agent` devolveu; com um `runtimeId` ou `workerId` de outro agente, a resposta é `invalid_input`.

   | Situação | O que fazer |
   |---|---|
   | A resposta se perdeu, ou o run está parado | Repita a chamada **idêntica**, com a mesma credencial: ela continua o mesmo run |
   | O run já terminou, com qualquer resultado | Gere **os dois** IDs de novo. A chamada idêntica só devolve o resultado antigo e não testa nada |
   | Só um dos dois IDs foi trocado | A resposta é `conflict` com `reason: "request_mismatch"` |

2. **Acompanhar**: chame `run_status` com `version`, `project_slug`, `runId` e `requestId`. O campo `state` pode ser `queued`, `running`, `checkpointed`, `succeeded`, `failed` ou `cancelled`. O motivo de uma falha não vem na resposta: veja `failureCode` no log `v3.run.finished` (`npx wrangler tail`, ou Logs do Worker no painel da Cloudflare) ou consulte o D1:

   ```bash
   npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT run_id, checkpoint, outcome, failure_code, finished_at FROM v3_runs WHERE project_id = 'mandeta-devflow-v3-operation' ORDER BY created_at DESC LIMIT 5"
   ```

3. **Conferir o artefato**: chame `collect_artifacts` com `version`, `project_slug`, `runId`, `requestId` e, se quiser, `artifactId: "output"`. A resposta traz só os metadados, sem o conteúdo.

4. **Conferir o orçamento**: o registro oficial é a tabela `v3_budget_runs` ([ADR-005](adr/ADR-005-authoritative-budget.md)).

   Situação do run de teste (troque o `run_id`). Ao terminar, `outcome` deve ser `settled` e o gasto fica em `spent_*`:

   ```bash
   npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT outcome, reserved_tokens, spent_tokens, reserved_cost_usd_micros, spent_cost_usd_micros FROM v3_budget_runs WHERE project_id = 'mandeta-devflow-v3-operation' AND run_id = 'teste-AAAAMMDD-1'"
   ```

   Total já comprometido do projeto, com o mesmo cálculo de `src/services/run-budget.ts`. O saldo é `remainingBudget`, em `V3_ROUTING_CONFIG`, menos estes valores:

   ```bash
   npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT COALESCE(SUM(CASE WHEN outcome IS NULL AND expires_at > unixepoch() * 1000 THEN MAX(reserved_tokens, spent_tokens) ELSE spent_tokens END), 0) AS tokens, COALESCE(SUM(CASE WHEN outcome IS NULL AND expires_at > unixepoch() * 1000 THEN MAX(reserved_cost_usd_micros, spent_cost_usd_micros) ELSE spent_cost_usd_micros END), 0) AS cost_usd_micros FROM v3_budget_runs WHERE project_id = 'mandeta-devflow-v3-operation'"
   ```

   O gasto pode ser maior que o uso real: uma geração interrompida, cujo uso não se conhece, fica cobrada pelo valor máximo.

---

## 6. Usar o kill switch e desligar o fluxo

Escolha pelo efeito desejado:

| Objetivo | Ação | Quando vale |
|---|---|---|
| Cancelar um run | `cancel_run` com `version`, `project_slug`, `runId` e `requestId` | Na hora, se nenhuma etapa estiver em andamento; senão, quando ela terminar |
| Impedir novos runs de um projeto | `projects.<slug>.policy.killSwitchEnabled = true` em `V3_ROUTING_CONFIG` | Depois do PR, do CI e do deploy |
| Impedir novos runs em todos os projetos | `V3_RUNS_ENABLED` com `"false"` | Depois do PR, do CI e do deploy |
| Impedir novas etapas de todos os runs | `npx wrangler secret delete V3_ORCHESTRATOR_TOKEN` | Assim que o segredo é removido |

- **Kill switch:** `route_agent` responde `status: "blocked"` com `reason: "kill_switch_enabled"`, e `start_run` responde `conflict` com o mesmo `reason`. Os runs já admitidos continuam ([ADR-004](adr/ADR-004-kill-switch.md)).
- **Etapa em andamento:** nenhuma dessas ações a interrompe. Uma geração já iniciada termina e é cobrada. Se uma gravação já tiver começado quando você cancelar, o run ainda pode terminar em `succeeded`.

### Parada total

1. Remova `V3_ORCHESTRATOR_TOKEN` do Worker. O Render passa a receber `500` com `auth_not_configured` e não avança nenhum run.
2. Cancele cada run ativo com `cancel_run`. O cancelamento não depende do Render. Para listar os runs ativos:

   ```bash
   npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT project_id, run_id, request_id, checkpoint FROM v3_runs WHERE finished_at IS NULL"
   ```

3. Publique `V3_RUNS_ENABLED` com `"false"`. Sem isso, `start_run` continua admitindo runs que não avançam.

O que não for cancelado é encerrado pelo cron depois do prazo de 2 horas, em geral até cerca de 2 horas e meia após a admissão. Não é uma garantia: o cron passa nos minutos 7 e 37, trata até 3 runs por vez e espera a etapa em andamento terminar ou vencer.

### Religar

1. Grave de novo `V3_ORCHESTRATOR_TOKEN` no Worker com o valor que está no Render. Se gerar outro, troque nos dois lados e espere o Render publicar.
2. Confira o `/health` do Render (seção 2).
3. Só então publique `V3_RUNS_ENABLED` com `"true"` ou desligue o kill switch, e faça um run de teste com IDs novos (seção 5).

---

## 7. Recuperação de incidentes

### O run não avança

Um run em `queued` por alguns minutos pode ser só o Render acordando. Antes de esperar, veja o motivo no log `v3.run.delivery_failed` do Worker (`src/services/run-delivery.ts`):

| `reason` | `status` | Causa provável | Ação |
|---|---|---|---|
| `timeout`, `unreachable` ou `http_status` | vazio, `502` ou `503` | Render acordando ou fora do ar | Abra `/health`. Se responder `200`, espere o reenvio ou repita o `start_run` idêntico. Se não, veja o deploy e os logs no Render e a seção "Supabase pausado" |
| `http_status` | `401` | `ORCHESTRATOR_AUTH_TOKEN` diferente nos dois lados | Grave o mesmo valor no Worker e no Render |
| `http_status` | `503`, com `/health` em `200` | Runs desligados no Render (`not_configured`) ou serviço ocupado (`busy`) | Procure `V3 runs are off` no log do Render e confira `V3_WORKER_URL` e `V3_ORCHESTRATOR_TOKEN` |
| `not_configured` | vazio | Configuração do Worker ausente ou token repetido | Confira `ORCHESTRATOR_URL` e `ORCHESTRATOR_AUTH_TOKEN` no Worker |

Se o log do Worker mostra `v3.run.delivered` e o run continua parado, procure `Worker refused` no log do Render. `HTTP 401` indica `V3_ORCHESTRATOR_TOKEN` diferente nos dois lados; `HTTP 500`, que ele está ausente, inválido ou repetido no Worker.

Esperar não resolve erro de token nem de configuração. O cron reenvia runs parados há mais de 5 minutos, nos minutos **7 e 37 de cada hora**, mas o run falha com `deadline_exceeded` 2 horas após a admissão. Depois de corrigir, repita o `start_run` idêntico se o run ainda estiver ativo; se já terminou, use IDs novos.

### Supabase pausado

- **Sintoma**: o `/health` pode falhar, os runs não avançam e um aviso `orchestrator_unavailable` aparece em `notices` na ferramenta `list_operator_actions`. Cada aviso está explicado em [`infra/README.md`](../infra/README.md).
- **Ação**:
  1. Reative o projeto no painel do Supabase e espere ele ficar disponível.
  2. Se o serviço não tiver subido enquanto o banco estava pausado, reinicie-o no Render.
  3. Confira o `/health` e siga "O run não avança" para os runs pendentes.

### Orçamento esgotado

- **Sintoma** (`src/services/runs.ts`): `start_run` responde `conflict` com `reason: "no_route"`, ou o run termina em `failed` com `failure_code` igual a `budget_exceeded`. `no_route` também ocorre com agente desativado, sem estimativa ou com o provedor temporariamente bloqueado por falhas. Confira o saldo com a consulta da seção 5.
- **Atenção**: `route_agent` compara o saldo com `estimates`, não com a reserva do run (52.160 tokens e 1.276 milionésimos de dólar). Ele pode responder `selected` e o run ainda falhar.
- **Ação**: aumente `projects.<slug>.remainingBudget` em `V3_ROUTING_CONFIG`, por PR. O valor é o limite total acumulado e não se renova. Depois do deploy, inicie outro run com `runId` e `requestId` novos.

### Cota de artefatos cheia

- **Sintoma**: o run termina em `failed` com `failure_code` igual a `artifact_quota_exceeded` (`src/services/run-steps.ts`). O limite é global: 9.000.000.000 bytes (`src/services/artifacts.ts`).

**1. Libere primeiro o que já foi excluído ou substituído.** Não remove nada ativo. Chame `manage_artifacts` e repita enquanto a resposta trouxer `more: true`:

```json
{ "project_slug": "<projeto>", "run_id": "<run>", "action": "release" }
```

O cron faz o mesmo a cada hora, para todos os projetos.

**2. Se não bastar, exclua artefatos ativos. A exclusão não tem volta.**

1. Confirme o projeto e o run com `collect_artifacts` e leia a lista inteira, seguindo `nextCursor`.
2. Confirme em `run_status` que o run já terminou. A exclusão também remove gravações em andamento.
3. Guarde o conteúdo de que ainda precisa, porque `collect_artifacts` não o devolve. Descubra a chave e baixe o objeto:

   ```bash
   npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT artifact_id, object_key, stored_bytes FROM v3_artifact_usage WHERE run_key = 'v3/<projeto>/<run>/' AND reservation_id IS NULL AND retired_at IS NULL"
   npx wrangler r2 object get "mandeta-devflow-v3-artifacts/<object_key>" --remote --file <arquivo>
   ```

   Abra o arquivo e confira o conteúdo antes de seguir.
4. Exclua o menor escopo que resolve. `delete_artifact` remove um artefato. `delete_run` remove **todos os artefatos do run**, mas mantém o registro do run:

   ```json
   { "project_slug": "<projeto>", "run_id": "<run>", "action": "delete_artifact", "artifact_id": "output", "confirm": true }
   ```

**3. Depois de excluir, nunca repita a exclusão.** Repetir apaga também o que foi gravado depois.

| Resposta | O que fazer |
|---|---|
| `more: false` | Terminou |
| `more: true` ou erro `release_unconfirmed` | Continue com `action: "release"` no mesmo projeto e run, até `more: false` |
| Resposta perdida ou outro erro | Veja com `collect_artifacts` se o artefato ainda aparece. Se não aparece, continue com `release`. Se aparece, volte ao passo 2 e confirme o alvo antes de decidir |

**Não apague objetos direto no R2** nem crie regras de expiração no bucket. Os objetos vazios que ficam são marcadores permanentes, que impedem uma gravação atrasada de reaparecer (`README.md`).

**Expiração automática:** `V3_ARTIFACT_RETENTION_DAYS` (1 a 3650 dias) vem desligada porque **exclui artefatos ativos de todos os projetos, sem volta** ([ADR-007](adr/ADR-007-artifact-retention.md)). Não a ligue como solução rápida para a cota.
