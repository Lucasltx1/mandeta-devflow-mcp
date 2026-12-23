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

O serviço no Render **não sobe**, e o log de deploy diz o motivo, quando:

- `ORCHESTRATOR_AUTH_TOKEN` está ausente ou fora do formato;
- `ORCHESTRATOR_DATABASE_URL` está ausente ou inválida, ou o banco não responde;
- `V3_WORKER_URL` e `V3_ORCHESTRATOR_TOKEN` estão preenchidos, mas um deles é inválido ou o token repete o `ORCHESTRATOR_AUTH_TOKEN`;
- `ORCHESTRATOR_CHECKPOINT_RETENTION_DAYS` está preenchida com um valor inválido.

Sem `V3_WORKER_URL` ou sem `V3_ORCHESTRATOR_TOKEN`, ele **sobe com os runs desligados**: grava `V3 runs are off` no log e recusa cada entrega com `503`.

**Conferir antes de continuar:** abra `<ORCHESTRATOR_URL>/health`. A primeira resposta pode levar cerca de 1 minuto. O esperado é `200` com `{"status":"ok"}`. Isso mostra só que o serviço está no ar: a rota não consulta o banco nem confere os tokens. A prova de que a comunicação funciona nos dois sentidos é o run de teste terminar em `succeeded` (seção 5).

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
   | A resposta se perdeu, ou o run está parado | Repita a chamada **idêntica**, com a mesma credencial. Ela continua o mesmo run e o entrega de novo ao Render, se não houver etapa em andamento |
   | O run já terminou, com qualquer resultado | Gere **os dois** IDs de novo. A chamada idêntica só devolve o resultado antigo e não testa nada |
   | `conflict` com `reason: "request_mismatch"` | O `runId` ou o `requestId` já foi usado em um pedido diferente: mudou o outro ID, a tarefa, o agente, o runtime, o worker ou a família da credencial. Repita com os dados originais ou gere os dois IDs de novo |

2. **Acompanhar**: chame `run_status` com `version`, `project_slug`, `runId` e `requestId`. O campo `state` pode ser `queued`, `running`, `checkpointed`, `succeeded`, `failed` ou `cancelled`. **O teste só passa com `succeeded`.** O motivo de uma falha não vem na resposta: veja `failureCode` no log `v3.run.finished` (`npx wrangler tail`, ou Logs do Worker no painel da Cloudflare) ou consulte o D1:

   ```bash
   npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT run_id, checkpoint, outcome, failure_code, finished_at FROM v3_runs WHERE project_id = 'mandeta-devflow-v3-operation' ORDER BY created_at DESC LIMIT 5"
   ```

3. **Conferir o artefato**: chame `collect_artifacts` com `version`, `project_slug`, `runId`, `requestId` e, se quiser, `artifactId: "output"`. **O teste só passa se `output` estiver na lista.** A resposta traz só os metadados, sem o conteúdo.

4. **Conferir o orçamento**: o registro oficial é a tabela `v3_budget_runs` ([ADR-005](adr/ADR-005-authoritative-budget.md)).

   Situação do run de teste (troque o `run_id`):

   ```bash
   npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT outcome, reserved_tokens, spent_tokens, reserved_cost_usd_micros, spent_cost_usd_micros FROM v3_budget_runs WHERE project_id = 'mandeta-devflow-v3-operation' AND run_id = 'teste-AAAAMMDD-1'"
   ```

   | `outcome` | Significado |
   |---|---|
   | `settled` | O run foi admitido e terminou; o gasto está em `spent_*`. **É o esperado no teste** |
   | `released` | O run terminou antes de ser admitido, sem gasto. Acontece, por exemplo, com `failure_code` igual a `budget_exceeded` ou `admission_interrupted` |
   | vazio | A reserva está aberta: o run ainda não terminou |

   Total já comprometido do projeto, com o mesmo cálculo de `src/services/run-budget.ts`:

   ```bash
   npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT COALESCE(SUM(CASE WHEN outcome IS NULL AND expires_at > unixepoch() * 1000 THEN MAX(reserved_tokens, spent_tokens) ELSE spent_tokens END), 0) AS tokens, COALESCE(SUM(CASE WHEN outcome IS NULL AND expires_at > unixepoch() * 1000 THEN MAX(reserved_cost_usd_micros, spent_cost_usd_micros) ELSE spent_cost_usd_micros END), 0) AS cost_usd_micros FROM v3_budget_runs WHERE project_id = 'mandeta-devflow-v3-operation'"
   ```

   Compare cada total com o limite correspondente de `remainingBudget`, em `V3_ROUTING_CONFIG`:

   - Se os dois totais estão dentro do limite, o saldo de cada medida é o limite menos o total. Um novo run precisa de saldo nas **duas**: 52.160 tokens e 1.276 milionésimos de dólar.
   - Se **qualquer** total passou do limite, o saldo é zero nas **duas** medidas, mesmo que sobre na outra.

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

1. **Pare as etapas.** Remova o segredo do Worker com `npx wrangler secret delete V3_ORCHESTRATOR_TOKEN`. O Render passa a receber `500` e não avança nenhum run.
2. **Cancele os runs ativos** com `cancel_run`, usando os dados desta consulta. O cancelamento não depende do Render:

   ```bash
   npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT project_id, run_id, request_id, checkpoint, cancel_requested FROM v3_runs WHERE finished_at IS NULL"
   ```

3. **Impeça novos runs.** Publique `V3_RUNS_ENABLED` com `"false"` e espere o deploy terminar. Até lá, `start_run` continua admitindo runs.
4. **Cancele o que entrou nesse intervalo.** Depois do deploy, repita a consulta e o cancelamento até ela não devolver nenhuma linha, e confira mais uma vez 1 minuto depois, porque um `start_run` ainda podia estar em andamento. Se um run continuar na lista:
   - com `cancel_requested` igual a `1`, havia uma etapa em andamento: repita o `cancel_run` depois de 2 minutos;
   - com `checkpoint` igual a `closing`, o resultado já foi decidido: o cron conclui o encerramento.

**A parada só está completa com a lista vazia.** Um run que sobrar volta a executar assim que o token for restaurado.

Não conte com o prazo de 2 horas para parar. Ele só torna o run elegível para encerramento: quem encerra é o cron, nos minutos 7 e 37, até 3 runs por vez e só sem etapa em andamento.

### Religar

1. Repita a consulta do passo 2 da parada. Se houver algum run, cancele-o antes de continuar.
2. Grave de novo `V3_ORCHESTRATOR_TOKEN` no Worker, com o valor que está no Render. Se gerar outro, troque nos dois lados e espere o Render publicar.
3. Confira o `/health` do Render (seção 2).
4. Desfaça **todas** as travas que foram ligadas: `V3_RUNS_ENABLED` volta a `"true"` **e** `killSwitchEnabled` volta a `false` em cada projeto. Uma só que fique ligada ainda bloqueia os runs. Publique e espere o deploy.
5. Faça um run de teste com IDs novos (seção 5). Se ele não terminar em `succeeded`, siga a seção 7.

---

## 7. Recuperação de incidentes

### O run não avança

Um run em `queued` por alguns minutos pode ser só o Render acordando. Antes de esperar, descubra em que sentido a comunicação falhou.

**1. O Worker entregou o run ao Render?** Veja o log do Worker (`src/services/run-delivery.ts`). `v3.run.delivered` significa que o Render **aceitou** o run, não que ele vai avançar: siga para a pergunta 2. Com `v3.run.delivery_failed`:

| `reason` | `status` | Causa provável | Ação |
|---|---|---|---|
| `not_configured` | vazio | No Worker, falta `ORCHESTRATOR_URL` ou `ORCHESTRATOR_AUTH_TOKEN`, o valor é inválido ou o token repete outro | Corrija no Worker (seção 2) |
| `timeout` ou `unreachable` | vazio | Render acordando ou fora do ar | Abra `/health`. Sem `200`, veja o deploy e os logs no Render e a seção "Supabase pausado" |
| `invalid_response` | `202` | Quem respondeu não foi a versão esperada do serviço, ou foi uma página do Render durante a partida | Abra `/health` e repita. Se persistir, confira `ORCHESTRATOR_URL` e se o último deploy do Render terminou |
| `http_status` | `401` | `ORCHESTRATOR_AUTH_TOKEN` diferente nos dois lados | Grave o mesmo valor no Worker e no Render |
| `http_status` | `503` | Três causas com o mesmo status: Render indisponível, runs desligados ou limite de 10 entregas simultâneas | Veja a lista abaixo |
| `http_status` | outro | Endereço errado ou versões diferentes do Worker e do Render | Confira `ORCHESTRATOR_URL` e o último deploy dos dois |

O log do Worker não diz qual das três causas gerou o `503`. Verifique nesta ordem:

1. `/health` não responde `200`: o Render está indisponível ou acordando.
2. `/health` responde `200` e o log do Render tem `V3 runs are off` desde a última partida: faltam `V3_WORKER_URL` ou `V3_ORCHESTRATOR_TOKEN` no Render.
3. `/health` responde `200` e essa mensagem não aparece: o Render estava acordando na hora ou no limite de entregas. Repita o `start_run` idêntico.

**2. O Render conseguiu chamar o Worker de volta?** Veja o log do Render:

| Mensagem no Render | Causa provável | Ação |
|---|---|---|
| `Worker refused ... HTTP 401` | `V3_ORCHESTRATOR_TOKEN` diferente nos dois lados | Grave o mesmo valor no Worker e no Render |
| `Worker refused ...` com outro status | Versões diferentes do Worker e do Render, ou `V3_WORKER_URL` errada | Confira a variável e o último deploy dos dois |
| `Delivery of run ... ended: not_active` com o run ainda ativo no `run_status` | O Render recebeu `404`: `V3_WORKER_URL` aponta para outro endereço | Corrija a variável no Render |
| `Worker did not answer ... HTTP 500` | `V3_ORCHESTRATOR_TOKEN` ausente, inválido ou repetido no Worker, ou outro erro no Worker | Procure `v3.orchestrator_auth_not_configured` no log do Worker: `reason` diz o que corrigir. Se não houver, procure o erro no mesmo horário |
| `Worker did not answer ...` com outro motivo | Worker indisponível ou `V3_WORKER_URL` errada | Confira a variável e o estado do Worker |
| `Delivery of run ... failed` com erro de PostgreSQL ou `PoolTimeout` | Banco indisponível | Seção "Supabase pausado" |

**Depois de corrigir**, veja o `run_status`. Se o run ainda estiver ativo, repita o `start_run` idêntico; se já terminou, use IDs novos. O problema só está resolvido quando um run termina em `succeeded`.

Esperar não resolve erro de token nem de configuração. O cron reenvia runs parados há mais de 5 minutos, nos minutos **7 e 37 de cada hora**, até 3 por vez. Passadas 2 horas da admissão, ele encerra o run com `deadline_exceeded` em vez de reenviá-lo. Um run que não chegou a ser admitido é encerrado depois de 10 minutos, com `admission_interrupted`.

### Supabase pausado

- **Sintoma**: os runs não avançam e o log do Render mostra erro de PostgreSQL ou `PoolTimeout`. O `/health` pode continuar em `200`, porque não consulta o banco; se o serviço reiniciar com o banco pausado, ele não sobe. Na verificação diária, um aviso `orchestrator_unavailable` pode aparecer em `notices` na ferramenta `list_operator_actions`. Cada aviso está explicado em [`infra/README.md`](../infra/README.md).
- **Ação**:
  1. Reative o projeto no painel do Supabase e espere ele ficar disponível.
  2. Se o serviço não tiver subido enquanto o banco estava pausado, reinicie-o no Render.
  3. Confira o `/health` e siga "O run não avança" para os runs pendentes.

### Orçamento esgotado

- **Sintoma** (`src/services/runs.ts`): `start_run` responde `conflict` com `reason: "no_route"`, ou o run termina em `failed` com `failure_code` igual a `budget_exceeded`. `no_route` também ocorre com agente desativado, sem estimativa ou com o provedor temporariamente bloqueado por falhas. Confira o saldo com a consulta da seção 5.
- **Atenção**: `route_agent` compara o saldo com `estimates`, não com a reserva do run (52.160 tokens e 1.276 milionésimos de dólar). Ele pode responder `selected` e o run ainda falhar.
- **Ação**: aumente `projects.<slug>.remainingBudget` em `V3_ROUTING_CONFIG`, por PR. O valor é o limite total acumulado e não se renova. Depois do deploy, inicie outro run com `runId` e `requestId` novos.

### Cota de artefatos cheia

- **Sintoma**: o run termina em `failed` com `failure_code` igual a `artifact_quota_exceeded` (`src/services/run-steps.ts`).
- **A cota é global**: 9.000.000.000 bytes somando todos os projetos e runs (`src/services/artifacts.ts`). O que ocupa o espaço pode estar em **outros** runs, não no que falhou. Total em uso:

  ```bash
  npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT accounted_bytes FROM v3_artifact_quota"
  ```

**1. Libere primeiro o que não está ativo, em todos os runs.** Esta consulta mostra onde está cada tipo:

```bash
npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT CASE WHEN retired_at IS NOT NULL THEN 'retirada' ELSE 'incerta' END AS tipo, run_key, artifact_id, COUNT(*) AS versoes, SUM(stored_bytes + reserved_bytes) AS bytes, datetime(MAX(reserved_at) / 1000, 'unixepoch') AS gravacao_mais_recente_utc FROM v3_artifact_usage WHERE retired_at IS NOT NULL OR reservation_id IS NOT NULL GROUP BY tipo, run_key, artifact_id ORDER BY bytes DESC LIMIT 50"
```

`run_key` tem o formato `v3/<projeto>/<run>/`. Comece pelas linhas com mais bytes:

- **`retirada`**: versão excluída ou substituída que ainda ocupa espaço. Chame `manage_artifacts` para o projeto e o run da linha e repita enquanto a resposta trouxer `more: true`:

  ```json
  { "project_slug": "<projeto>", "run_id": "<run>", "action": "release" }
  ```

- **`incerta`**: gravação sem confirmação, que continua reservando espaço. `release` não age sobre ela. Use `reconcile` no artefato da linha:

  ```json
  { "project_slug": "<projeto>", "run_id": "<run>", "action": "reconcile", "artifact_id": "<artefato>" }
  ```

  Na resposta, `released` conta o que foi liberado; `settled`, as gravações que existiam no R2 e viraram a versão ativa, que continua ocupando espaço; `pending`, as que ainda não puderam ser resolvidas, em geral por terem menos de 1 hora. Nesse caso, tente mais tarde.

Repita a consulta até não sobrar nada a liberar e confira o total em uso. O cron faz o mesmo de hora em hora, em lotes. Não altere essas linhas direto no D1.

**2. Se não bastar, exclua artefatos ativos. A exclusão não tem volta.** Os runs que mais ocupam espaço com artefatos ativos:

```bash
npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT run_key, COUNT(*) AS artefatos, SUM(stored_bytes) AS bytes FROM v3_artifact_usage WHERE reservation_id IS NULL AND retired_at IS NULL GROUP BY run_key ORDER BY bytes DESC LIMIT 20"
```

1. Confirme o projeto e o run com `collect_artifacts` e leia a lista inteira, seguindo `nextCursor`.
2. Confirme em `run_status` que o run já terminou. A exclusão também remove gravações em andamento.
3. Guarde o conteúdo de que ainda precisa, porque `collect_artifacts` não o devolve. Descubra a chave, **anote cada `object_key`** e baixe o objeto:

   ```bash
   npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT artifact_id, object_key, stored_bytes FROM v3_artifact_usage WHERE run_key = 'v3/<projeto>/<run>/' AND reservation_id IS NULL AND retired_at IS NULL"
   npx wrangler r2 object get "mandeta-devflow-v3-artifacts/<object_key>" --remote --file <arquivo>
   ```

   Abra o arquivo e confira o conteúdo antes de seguir.
4. Exclua o menor escopo que resolve. `delete_artifact` remove um artefato. `delete_run` remove **todos os artefatos do run**, mas mantém o registro do run:

   ```json
   { "project_slug": "<projeto>", "run_id": "<run>", "action": "delete_artifact", "artifact_id": "output", "confirm": true }
   ```

**3. Depois de excluir, não repita a exclusão às cegas.** Repetir apaga também o que foi gravado depois.

| Resposta | O que fazer |
|---|---|
| `more: false` | Terminou |
| `more: true` ou erro `release_unconfirmed` | Continue com `action: "release"` no mesmo projeto e run, até `more: false` |
| Resposta perdida ou outro erro | Confira o que restou, como abaixo, antes de decidir |

Para saber se a exclusão valeu, consulte todo o escopo do run e compare com as chaves anotadas:

```bash
npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT artifact_id, object_key, CASE WHEN retired_at IS NOT NULL THEN 'retirada' WHEN reservation_id IS NOT NULL THEN 'incerta' ELSE 'ativa' END AS situacao FROM v3_artifact_usage WHERE run_key = 'v3/<projeto>/<run>/'"
```

- **O alvo não tem linha `ativa`**: a exclusão valeu. Se houver linhas `retirada`, continue com `release`.
- **A linha `ativa` tem a mesma `object_key` anotada**: a exclusão não valeu. Confirme o alvo e exclua de novo.
- **A linha `ativa` tem outra `object_key`**: é uma gravação nova. Não repita; volte ao passo 2 e decida de novo.

Em `delete_run`, o alvo são todos os artefatos do run: confira todas as linhas, não só `output`.

**4. Teste a gravação.** O run que falhou não continua. Inicie outro com `runId` e `requestId` novos (seção 5).

**Não apague objetos direto no R2** nem crie regras de expiração no bucket. Os objetos vazios que ficam são marcadores permanentes, que impedem uma gravação atrasada de reaparecer (`README.md`).

**Expiração automática:** `V3_ARTIFACT_RETENTION_DAYS` (1 a 3650 dias) vem desligada porque **exclui artefatos ativos de todos os projetos, sem volta** ([ADR-007](adr/ADR-007-artifact-retention.md)). Não a ligue como solução rápida para a cota.
