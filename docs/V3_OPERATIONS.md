# Guia de Operação do V3 em Produção

Este guia descreve os passos do operador para configurar, ativar, testar, monitorar, desligar e recuperar o fluxo V3 em produção (Cloudflare Worker + orchestrator no Render + Supabase).

> **Segurança**: nunca registre valores reais de segredos ou tokens em arquivos versionados, PRs ou logs. Este documento cita apenas os **nomes** das variáveis e onde cadastrá-las.

---

## 1. Conferir e cadastrar `V3_ROUTING_CONFIG`

O binding `V3_ROUTING_CONFIG` define as concessões por família (`agentGrants`), políticas (`policy`), orçamento total (`remainingBudget`) e estimativas (`estimates`) de cada projeto.

- **Onde cadastrar**: em `vars` no arquivo `wrangler.jsonc` (publicado pelo deploy em `.github/workflows/deploy.yml`). Não crie uma variável ou segredo com o mesmo nome no painel da Cloudflare.
- **Projetos configurados**: `mandeta-devflow-v3-operation` e `mandeta-devflow-v3-quality`, este só para testar a qualidade dos documentos com tarefas curtas. Cada família tem concessão em um único projeto, e a de `claude` está em `mandeta-devflow-v3-quality`: com essa credencial, um pedido em `mandeta-devflow-v3-operation` é recusado com `forbidden`. O operador usa os dois.
- **Detalhes do schema**: veja [`docs/V3_ROUTING_CONFIG.md`](V3_ROUTING_CONFIG.md) e [`src/mcp/access.ts`](../src/mcp/access.ts).
- **Requisitos mínimos para `start_run`**:
  - Capacidade `text-generation` no projeto e, para credenciais de agente, também na concessão da família. O operador não precisa de concessão.
  - Uma entrada em `estimates` para o `agentId` usado.
  - Política e saldo em `remainingBudget` que cubram a reserva de um run, que depende do modelo do agente (`runReservation`, em `src/services/runs.ts`):

    | Agente | Modelo | `maxTokensPerRun` | `maxCostUsdMicrosPerRun` |
    |---|---|---|---|
    | `writer` | `granite-4.0-h-micro` | `52160` | `1276` |
    | `writer-gemma` | `gemma-4-26b-a4b-it` | `52160` | `6036` |

    Os dois projetos aceitam os dois agentes. **Prefira o `writer-gemma`:** nas cinco tarefas de teste, ele cumpriu 16 dos 18 itens pedidos, e o `writer`, 5 ([ADR-006](adr/ADR-006-first-v3-run.md)). Confira o documento antes de usar, porque ele também erra. Em um projeto cuja política cubra só o Granite, um agente com o Gemma é recusado com `policy_below_reservation`.

---

## 2. URL e tokens entre Worker e Render

A comunicação entre o Cloudflare Worker e o orchestrator no Render é autenticada nos dois sentidos, com dois segredos diferentes entre si e de todos os outros tokens. Cada um precisa ter 32 caracteres ou mais e usar só `A-Z a-z 0-9 - . _ ~ + /`, com `=` apenas no fim (`orchestrator/app/auth.py`). O Worker aceita também outros caracteres, mas o Render não sobe com eles. Para gerar um valor: `python -c "import secrets; print(secrets.token_urlsafe(32))"`.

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

Com credencial de operador, chame `register_v3_agent` (`src/mcp/server.ts`). O exemplo registra o `writer` em `mandeta-devflow-v3-operation`. Cada agente precisa de um registro próprio em cada projeto de `V3_ROUTING_CONFIG`: a mesma chamada, com outro `project_slug`. O provedor, o modelo, o runtime e o worker que faltarem são criados com os IDs informados:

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

- **Outro modelo:** para o Gemma, faça a mesma chamada com `agentId` igual a `writer-gemma`, `displayName` igual a `Writer Gemma` e `modelId` igual a `gemma-4-26b-a4b-it`. Mantenha o `writer`: os dois convivem no projeto, e o `agentId` do `start_run` escolhe o modelo.
- **Agente que já existe:** a chamada acima não muda nada e responde `conflict` com a revisão atual em `revision`. Para atualizar, repita com `expected_revision` igual a esse número e **todos os campos**, porque a atualização substitui o registro inteiro.
- **Conferir a rota:** chame `route_agent`, que não inicia nenhum run. O exemplo é do operador; para conferir o `writer` de `mandeta-devflow-v3-quality`, troque `project_slug`. A credencial `claude` só pode usar `mandeta-devflow-v3-quality`:

```json
{
  "project_slug": "mandeta-devflow-v3-operation",
  "required_capabilities": ["text-generation"]
}
```

Se só o `writer` puder ser escolhido, a resposta tem `status: "selected"`, `agentId: "writer"`, `providerId: "workers-ai"` e `modelId: "granite-4.0-h-micro"`. O roteador aceita qualquer modelo do registro, mas `start_run` recusa com `model_not_served` os que não estão na tabela da seção 1 (`RUN_MODELS`, em `src/services/runs.ts`). Anote `runtimeId` e `workerId`: eles vão no `start_run`.

Com os dois agentes registrados, `route_agent` devolve só o mais bem classificado, que pode ser qualquer um dos dois: receber `writer-gemma` não é erro de configuração. Para conferir um agente específico, exclua o outro:

- `writer`: acrescente `"exclude_agent_ids": ["writer-gemma"]` e espere `granite-4.0-h-micro`.
- `writer-gemma`: acrescente `"exclude_agent_ids": ["writer"]` e espere `gemma-4-26b-a4b-it`.

---

## 4. Ligar o fluxo V3

O início de novos runs V3 é controlado por `V3_RUNS_ENABLED` (`src/env.ts`), que já está como `"true"` em `vars` do `wrangler.jsonc`:

- Para mudar, abra um PR para `main`; o valor passa a valer depois do deploy. Antes de voltar a `"true"`, confirme que nenhuma pausa depende dele ("Religar", na seção 6).
- Qualquer valor diferente de `"true"`, ou a ausência da variável, impede novos runs: `start_run` responde `conflict` com `reason: "runs_disabled"`.

---

## 5. Fazer um run de teste e conferir run, artefato e orçamento

**Limites** (`src/services/runs.ts`): 1 run ativo por projeto e 10 por dia (UTC) no total. `runId` tem até 64 caracteres. `taskId` é o número, em texto, de uma tarefa que existe no projeto.

**Antes de iniciar qualquer run** — um teste, um run com IDs novos ou a repetição de uma chamada cujo run está em `not_found` ou `queued` — confira, nesta ordem:

- **Travas:** `V3_RUNS_ENABLED` está em `"true"`, o kill switch do projeto está desligado e não há parada total em curso: pergunte ao responsável pelo fluxo, porque ela começa antes de a trava ser publicada. Se houver trava ou parada, espere: quem a mantém decide quando retirá-la (seção 6). Não a retire só para iniciar o run.
- **Espaço:** a consulta de espaço ("Cota de artefatos cheia", passo 2, na seção 7) mostra `pendencias` igual a zero **e** `livres` maior que zero. Sem as duas condições, não inicie: o run pode gerar o texto, gastar orçamento e só então falhar ao gravar. Siga aquela seção.

**Antes de repetir um `start_run`** — porque a resposta se perdeu ou o run está parado — chame `run_status` (item 2, abaixo) e siga pelo resultado. **Risco:** a repetição pode criar ou admitir um run, que gasta orçamento se chegar à geração, ou entregar de novo ao Render um run já admitido, mesmo com uma trava ligada (`startRun` e `admitRun`, em `src/services/runs.ts`).

| `run_status` | O que fazer |
|---|---|
| `not_found` ou `queued` | Refaça as duas checagens acima; a consulta sozinha não as substitui. Só com as duas em ordem, repita a chamada **idêntica**, com a mesma credencial |
| `running` | Não repita: há uma etapa em andamento. Consulte de novo depois |
| `checkpointed` | Confirme que não há trava nem parada total em curso (seção 6) e só então repita a chamada **idêntica**, com a mesma credencial |
| `succeeded`, `failed` ou `cancelled` | O run terminou: siga a tabela do item 1 |

Se uma checagem falhar, não repita. Quando o impedimento acabar, consulte `run_status` de novo e volte a esta tabela, **com os mesmos IDs**: IDs novos são só para um teste novo ou para substituir um run que terminou em `failed` ou `cancelled`. Esperar não segura um run já admitido: o cron ainda pode entregá-lo ao Render. Se ele não deve avançar, cancele-o com `cancel_run`. Com `not_found` não há o que cancelar, mas a chamada original ainda pode estar em andamento e criar o run: consulte de novo depois.

**Se a concessão da família mudou de projeto depois que o run foi criado** — é o caso dos runs que `claude` iniciou em `mandeta-devflow-v3-operation` — a tabela acima não basta, porque a credencial original não alcança mais o run:

- **Com a credencial original:** `start_run`, `run_status`, `cancel_run` e `collect_artifacts` respondem `forbidden` com o slug antigo. Sem `project_slug`, todas usam o projeto novo: um `not_found` ali **não** prova que o run não existe, e um `start_run` pode **criar outro run** nesse projeto.
- **Com a credencial de operador e o slug antigo:** `run_status`, `cancel_run` e `collect_artifacts` funcionam. **Não repita o `start_run`**: a família que iniciou o run faz parte do pedido, e a resposta é `conflict` com `reason: "request_mismatch"` (`findRequest`, em `src/services/runs.ts`). Se `run_status` responder `not_found`, a mesma chamada feita pelo operador não é uma repetição: ela pode criar um run dele.
- **O run não depende da concessão para continuar.** O cron ainda pode entregar ao Render um run já admitido e parado, até o prazo de 2 horas após a admissão, e encerra como `failed` o que não foi admitido em 10 minutos (`sweepRuns`, em `src/services/run-delivery.ts`). Acompanhe com `run_status`; se o run não deve avançar, o operador o cancela com `cancel_run`.
- **Para substituir um run que terminou em `failed` ou `cancelled`**, use IDs novos: o operador, no projeto antigo; a família, só no projeto da concessão atual e com uma tarefa dele.

**Escolha o projeto do teste antes de começar.** Os exemplos desta seção são do **operador**, em `mandeta-devflow-v3-operation`. Com a credencial `claude`, ou para testar em `mandeta-devflow-v3-quality`, troque **tudo junto**:

- `project_slug` em `route_agent`, `start_run`, `run_status` e `collect_artifacts`;
- `taskId`, pelo número de uma tarefa desse projeto;
- `project_id` em **todas** as consultas ao D1 desta seção: com o projeto errado, elas mostram os runs e o saldo de outro projeto. Compare o total com o `remainingBudget` do projeto escolhido.

Antes do `start_run`, `route_agent` nesse projeto precisa responder `status: "selected"` com o agente que você vai usar, `writer` ou `writer-gemma` (seção 3). Se responder `no_route`, confira primeiro se ele está registrado no projeto.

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
   | A resposta se perdeu, ou o run está parado | Não repita ainda: siga "Antes de repetir um `start_run`", acima |
   | O run terminou em `succeeded` | Não inicie outro: siga para o item 3. Um run novo gera e cobra de novo. Se `output` não estiver na lista, siga "`output` fora da lista", no item 3, antes de decidir por outro run. Só gere os dois IDs de novo para um teste novo, por exemplo ao religar o fluxo |
   | O run terminou em `failed` ou `cancelled` | A chamada idêntica só devolve esse resultado. Corrija a causa e, se ainda precisar do run, gere **os dois** IDs de novo |
   | `conflict` com `reason: "request_mismatch"` | O `runId` ou o `requestId` já foi usado no mesmo projeto em um pedido diferente: mudou o outro ID, a tarefa, o agente, o runtime, o worker ou a família da credencial. **Não gere IDs novos ainda**: o run original pode ter concluído, e outro geraria e cobraria de novo. Localize-o no D1 pelo `runId` ou pelo `requestId` (consulta do passo 4 de "Parada total", na seção 6), veja o estado e siga "Antes de repetir um `start_run`", com os dados e a credencial originais, salvo se a concessão da família mudou de projeto: esse caso também está lá. IDs novos só para um pedido que seja mesmo outro, ou para substituir um run que terminou em `failed` ou `cancelled` |
   | Erro `not_configured` | O Worker recusou o pedido antes de consultar ou criar o run. Veja "O run não avança", na seção 7 |

2. **Acompanhar**: chame `run_status` com `version`, `project_slug`, `runId` e `requestId`. O campo `state` pode ser `queued`, `running`, `checkpointed`, `succeeded`, `failed` ou `cancelled`. **O teste só passa com `succeeded`.** O motivo de uma falha não vem na resposta: veja `failureCode` no log `v3.run.finished` (`npx wrangler tail`, ou Logs do Worker no painel da Cloudflare) ou consulte o D1:

   ```bash
   npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT run_id, checkpoint, outcome, failure_code, finished_at FROM v3_runs WHERE project_id = 'mandeta-devflow-v3-operation' ORDER BY created_at DESC LIMIT 5"
   ```

   Com `failure_code` igual a `generation_failed`, o motivo de cada tentativa está no log `model_gateway.provider_failed` do Worker, cujo `requestId` é `<runId>:generation-1` ou `<runId>:generation-2`. Em `reason`, `timed out` quer dizer que o modelo passou de 100 segundos (`MODEL_TIMEOUT_MS`, em `src/services/run-steps.ts`), e `call failed`, que o Workers AI recusou ou interrompeu a chamada, por exemplo sem cota. Uma resposta vazia do modelo não gera esse log. Não repita com IDs novos sem saber o motivo: cada tentativa que falha é cobrada pelo valor máximo.

   Com `failure_code` igual a `output_truncated`, o modelo parou no limite de saída, de 2.048 tokens (`MAX_OUTPUT_TOKENS`, em `src/services/runs.ts`), e o texto ficou incompleto. O Worker conclui isso pelo motivo que o provedor informa (`length`) ou, sem ele, pela contagem de tokens de saída informada (`src/services/model-gateway.ts`). O texto não é gravado, e o run cobra o uso informado; a contagem que o provedor não informar é cobrada pela estimativa máxima. Repetir a mesma tarefa tende a dar o mesmo resultado: peça um documento menor ou divida a tarefa antes de iniciar outro run.

   Os logs `v3.run.*` trazem `runId` e ajudam a localizar o run, mas **não substituem a consulta ao D1**, que guarda o estado oficial. Nem todo run criado gera um log, então a falta dele não prova que o run não existe. Decida pelo `run_status` ou pelo D1.

3. **Conferir o artefato**: chame `collect_artifacts` com `version`, `project_slug`, `runId`, `requestId` e, se quiser, `artifactId: "output"`. **O teste só passa se `output` estiver na lista.** A resposta traz só os metadados, sem o conteúdo.

   **`output` fora da lista** em um run `succeeded`: confirme no D1, com a consulta de versões do run ("Cota de artefatos cheia", item 2 do passo 3, na seção 7). Sem linha `ativa` para `output`, ele não está mais disponível. O motivo pode ser uma exclusão ou a expiração automática, se estiver ligada. O log `mcp.artifacts_delete` no Worker é só uma **pista**: ele sai antes da exclusão (`manageArtifacts`, em `src/mcp/server.ts`) e aparece mesmo que ela falhe. Não conclua por ele que o artefato foi excluído.

4. **Conferir o orçamento**: o registro oficial é a tabela `v3_budget_runs` ([ADR-005](adr/ADR-005-authoritative-budget.md)).

   Situação do run de teste (troque o `run_id`):

   ```bash
   npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT outcome, datetime(expires_at / 1000, 'unixepoch') AS expira_utc, reserved_tokens, spent_tokens, reserved_cost_usd_micros, spent_cost_usd_micros FROM v3_budget_runs WHERE project_id = 'mandeta-devflow-v3-operation' AND run_id = 'teste-AAAAMMDD-1'"
   ```

   | `outcome` | Significado |
   |---|---|
   | `settled` | O run foi admitido e terminou; o gasto está em `spent_*`. **É o esperado no teste** |
   | `released` | O run terminou antes de ser admitido, sem gasto. Acontece, por exemplo, com `failure_code` igual a `budget_exceeded` ou `admission_interrupted` |
   | vazio | A reserva não foi fechada. Até `expires_at` (24 horas após a reserva), ela conta no saldo pelo maior valor entre reservado e gasto; depois, só pelo gasto |

   Total já comprometido do projeto, com o mesmo cálculo de `src/services/run-budget.ts`:

   ```bash
   npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT COALESCE(SUM(CASE WHEN outcome IS NULL AND expires_at > unixepoch() * 1000 THEN MAX(reserved_tokens, spent_tokens) ELSE spent_tokens END), 0) AS tokens, COALESCE(SUM(CASE WHEN outcome IS NULL AND expires_at > unixepoch() * 1000 THEN MAX(reserved_cost_usd_micros, spent_cost_usd_micros) ELSE spent_cost_usd_micros END), 0) AS cost_usd_micros FROM v3_budget_runs WHERE project_id = 'mandeta-devflow-v3-operation'"
   ```

   A consulta arredonda a hora para segundos, então uma reserva que acabou de vencer ainda pode ser contada. Compare cada total com o limite correspondente de `remainingBudget`, em `V3_ROUTING_CONFIG`:

   - Se os dois totais estão dentro do limite, o saldo de cada medida é o limite menos o total. Um novo run precisa de saldo nas **duas**, no valor da reserva do modelo dele (tabela da seção 1).
   - Se **qualquer** total passou do limite, o saldo é zero nas **duas** medidas, mesmo que sobre na outra.

   O gasto pode ser maior que o uso real: uma geração interrompida, cujo uso não se conhece, fica cobrada pelo valor máximo.

---

## 6. Usar o kill switch e desligar o fluxo

Escolha pelo efeito desejado:

| Objetivo | Ação | Quando vale |
|---|---|---|
| Cancelar um run | `cancel_run` com `version`, `project_slug`, `runId` e `requestId` | Na hora, se nenhuma etapa estiver em andamento; senão, quando ela terminar |
| Impedir novos runs de um projeto | `projects.<slug>.policy.killSwitchEnabled = true` em `V3_ROUTING_CONFIG` | Para as chamadas que começarem depois do PR, do CI e do deploy |
| Impedir novos runs em todos os projetos | `V3_RUNS_ENABLED` com `"false"` | Para as chamadas que começarem depois do PR, do CI e do deploy |
| Impedir que o Render inicie novas etapas, em todos os runs | `npx wrangler secret delete V3_ORCHESTRATOR_TOKEN` | Para as chamadas que chegarem depois da remoção |

- **Kill switch:** `route_agent` responde `status: "blocked"` com `reason: "kill_switch_enabled"`, e `start_run` recusa a **criação** de um run com `conflict` e o mesmo `reason`, se `V3_RUNS_ENABLED` permitir runs. Repetir a chamada de um run que já existe não segue essa regra: sem admissão, ele pode terminar em `failed`; já admitido, continua ([ADR-004](adr/ADR-004-kill-switch.md)).
- **A trava sozinha não confirma uma parada.** Isso vale para o kill switch e para `V3_RUNS_ENABLED`:
  - **Risco:** uma chamada de `start_run` que já estava em andamento quando a trava entrou em vigor ainda pode criar e admitir um run. Repetir a chamada de um run já admitido pode provocar nova tentativa de entrega ao Render, e o cron também pode tentar (`startRun`, em `src/services/runs.ts`; `sweepRuns`, em `src/services/run-delivery.ts`).
  - **O que fazer:** com a trava ligada, não repita nenhum `start_run`. Para parar um run conhecido, use `cancel_run` e confira o resultado em `run_status`. Para confirmar que nada mais vai executar, siga "Parada total", abaixo, até o fim.
- **Etapa em andamento:** nenhuma dessas ações a interrompe. Remover o token também não barra uma chamada do Render que o Worker já autenticou: ela ainda pode **iniciar** uma etapa logo depois. Uma geração já iniciada termina e é cobrada. Se uma gravação já tiver começado quando você cancelar, o run ainda pode terminar em `succeeded`.

### Parada total

**Antes de começar, anote as travas que já estavam ligadas:** o valor de `V3_RUNS_ENABLED` e o `killSwitchEnabled` de cada projeto em `V3_ROUTING_CONFIG`. Elas não fazem parte desta parada: não as desligue, nem ao religar.

1. **Pare as etapas.** Remova o segredo do Worker com `npx wrangler secret delete V3_ORCHESTRATOR_TOKEN`. As próximas chamadas do Render recebem `500`. Isso **não** confirma a interrupção: uma etapa em andamento continua, e uma chamada já autenticada ainda pode iniciar uma geração, que será cobrada, ou uma gravação. Os passos seguintes completam a parada.
2. **Cancele os runs ativos** com `cancel_run`, usando os dados desta consulta. O cancelamento não depende do Render:

   ```bash
   npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT project_id, run_id, request_id, checkpoint, cancel_requested FROM v3_runs WHERE finished_at IS NULL"
   ```

3. **Impeça novos runs.** Publique `V3_RUNS_ENABLED` com `"false"` e espere o deploy terminar. Até lá, `start_run` continua admitindo runs.
4. **Comprove que as chamadas antigas não podem mais criar runs.** Um `start_run` recebido antes do fim do deploy segue as regras antigas e ainda pode criar um run depois dele. Para cada chamada feita antes disso, em todos os clientes:
   - **respondeu com o estado do run ou com um erro da própria ferramenta**: não cria mais nada;
   - **ficou sem resposta, deu timeout, foi cancelada no cliente ou voltou com erro de rede ou de proxy**: isso **não** prova nada: ela ainda pode estar em andamento. Os Logs do Worker também não provam: os `v3.run.*` trazem `runId`, mas um run pode ser criado sem gerar nenhum deles, e a falta do log não mostra que a chamada terminou. A única prova aceita aqui é já existir em `v3_runs` um run do mesmo projeto com o `runId` ou o `requestId` dela. Os dois são únicos por projeto, então a chamada antiga não consegue mais criar um run, mesmo que ainda esteja em andamento e mesmo que esse run já esteja cancelado:

     ```bash
     npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT project_id, run_id, request_id, outcome, finished_at FROM v3_runs WHERE project_id = '<projeto>' AND (run_id = '<run>' OR request_id = '<request>')"
     ```

   Se faltar a prova para alguma chamada, ou se você não tiver certeza de conhecer todos os clientes, a parada fica **pendente**. **Não reabra os runs para obter a prova**: outro cliente poderia iniciar um run durante a pausa. Repita a consulta depois, porque o registro pode aparecer; esperar, sozinho, não substitui a prova. Enquanto a parada estiver pendente, não restaure o token, salvo pela decisão descrita em "Religar".
5. **Cancele o que entrou nesse intervalo.** Repita a consulta e o cancelamento até ela não devolver nenhuma linha. Se um run continuar na lista:
   - com `cancel_requested` igual a `1`, havia uma etapa em andamento: repita o `cancel_run` depois de 2 minutos;
   - com `checkpoint` igual a `closing`, o resultado já foi decidido: o cron conclui o encerramento.

**A parada só está completa com o passo 4 comprovado e, depois dele, a lista vazia.** Um run ainda ativo pode voltar a executar quando o token for restaurado.

O cron continua funcionando sem o token e pode encerrar runs vencidos, mas não conte com ele para parar: veja os prazos em "O run não avança", na seção 7.

### Religar

1. Antes de restaurar o token, confirme, **nesta ordem**:
   - **O passo 4 está comprovado para todas as chamadas.** Se não estiver, só o responsável pelo fluxo pode decidir religar assim mesmo, encerrando a pausa. O risco é a chamada antiga criar um run depois disso, dentro do limite diário e do orçamento. Se o projeto dessa chamada tiver uma trava que vai continuar ligada, quem a mantém também precisa concordar.
   - **Nenhuma outra pausa ou manutenção depende do token removido ou das travas**, inclusive uma que tenha começado depois da sua parada. Pergunte aos responsáveis e veja os PRs recentes que mudaram `V3_RUNS_ENABLED` ou `V3_ROUTING_CONFIG`. Se houver, não religue: espere ela terminar.
   - **Por último, a lista de runs ativos está vazia.** Consulte-a de novo agora, mesmo que já tenha vindo vazia antes: uma chamada antiga pode ter criado um run nesse meio-tempo. Se aparecer algum, cancele-o e repita a consulta até ela vir vazia. Só então restaure o token: conferir depois é tarde para impedir uma etapa.
2. Grave de novo `V3_ORCHESTRATOR_TOKEN` no Worker, com o valor que está no Render. Se gerar outro, troque nos dois lados e espere o Render publicar.
3. Confira o `/health` do Render (seção 2) e, com as travas ainda ligadas, repita a lista de runs ativos. Se aparecer algum, cancele-o.
4. Confirme de novo que nenhuma outra pausa depende das travas e desfaça só as **ligadas nesta parada**. As que você anotou como já ligadas antes dela continuam ligadas: desligá-las é outra decisão, de quem as ligou. Se `V3_RUNS_ENABLED` estava em `"true"`, volte a esse valor, publique e espere o deploy. Os projetos com kill switch ligado continuam bloqueados.
5. Faça um run de teste com IDs novos (seção 5), em um projeto sem trava ligada. O exemplo da seção 5 é do projeto `mandeta-devflow-v3-operation`: em outro, troque `project_slug`, use em `taskId` o número de uma tarefa desse projeto e, em `agentId`, `runtimeId` e `workerId`, o que `route_agent` devolver para ele. A resposta precisa ter `status: "selected"` e um modelo que `start_run` aceite (seção 3); sem isso, use outro projeto ou adie o teste. Troque também o projeto nas consultas. Se todos continuarem bloqueados, não há teste a fazer agora. O run precisa cumprir todos os critérios: `succeeded`, artefato `output` na lista e orçamento `settled`. Se falhar, siga a seção 7. O `/health` sozinho não prova que o fluxo voltou.

---

## 7. Recuperação de incidentes

### O run não avança

Um run em `queued` por alguns minutos pode ser só o Render acordando. Antes de esperar, descubra em que ponto a comunicação falhou.

**0. O `start_run` respondeu com erro `not_configured`?** Então a configuração do Worker está ausente ou inválida. Essa chamada não criou run, não reenviou um run existente e **não gerou** `v3.run.delivery_failed`: não procure esse log. Confira, no Worker, `ORCHESTRATOR_URL`, `ORCHESTRATOR_AUTH_TOKEN` (formato e se não repete outro token) e `V3_ROUTING_CONFIG` (seções 1 e 2). Corrija primeiro e só então siga "Depois de corrigir", abaixo, antes de repetir o `start_run`. Se o erro for só no `V3_ROUTING_CONFIG`, o cron ainda pode reenviar runs já admitidos; com `ORCHESTRATOR_URL` ou `ORCHESTRATOR_AUTH_TOKEN` errados, nem ele consegue.

**1. O Worker entregou o run ao Render?** Veja o log do Worker (`src/services/run-delivery.ts`). `v3.run.delivered` significa que o Render **aceitou** o run, não que ele vai avançar: siga para a pergunta 2. Com `v3.run.delivery_failed`:

| `reason` | `status` | Causa provável | Ação |
|---|---|---|---|
| `not_configured` | vazio | O cron tentou reenviar um run existente, mas, no Worker, falta `ORCHESTRATOR_URL` ou `ORCHESTRATOR_AUTH_TOKEN`, o valor é inválido ou o token repete outro | Corrija no Worker (seção 2) |
| `timeout` ou `unreachable` | vazio | Render acordando ou fora do ar | Abra `/health`. Sem `200`, veja o deploy e os logs no Render e a seção "Supabase pausado" |
| `invalid_response` | `202` | Quem respondeu não foi a versão esperada do serviço, ou foi uma página do Render durante a partida | Abra `/health` e siga "Depois de corrigir", abaixo. Se persistir, confira `ORCHESTRATOR_URL` e se o último deploy do Render terminou |
| `http_status` | `401` | `ORCHESTRATOR_AUTH_TOKEN` diferente nos dois lados | Grave o mesmo valor no Worker e no Render |
| `http_status` | `503` | Três causas com o mesmo status: Render indisponível, runs desligados ou limite de 10 entregas simultâneas | Veja a lista abaixo |
| `http_status` | outro | Endereço errado ou versões diferentes do Worker e do Render | Confira `ORCHESTRATOR_URL` e o último deploy dos dois |

O log do Worker não diz qual das três causas gerou o `503`. Verifique nesta ordem:

1. `/health` não responde `200`: o Render está indisponível ou acordando.
2. `/health` responde `200` e o log do Render tem `V3 runs are off` desde a última partida: faltam `V3_WORKER_URL` ou `V3_ORCHESTRATOR_TOKEN` no Render.
3. `/health` responde `200` e essa mensagem não aparece: o Render estava acordando na hora ou no limite de entregas. Siga "Depois de corrigir", abaixo.

**2. O Render conseguiu chamar o Worker de volta?** Veja o log do Render:

| Mensagem no Render | Causa provável | Ação |
|---|---|---|
| `Worker refused ... HTTP 401` | O Worker recusou a credencial naquele horário: em geral, `V3_ORCHESTRATOR_TOKEN` diferente nos dois lados | **Antes de gravar o token no Worker**, veja o horário do log e pergunte ao responsável pelo fluxo se há uma pausa ou parada total. O `401` pode ser anterior a uma parada, que remove esse token de propósito: regravá-lo reabre as chamadas do Render ao Worker, e runs ainda ativos podem voltar a avançar, mesmo com as travas ligadas. Se houver, não o grave e siga "Religar", na seção 6. Só com a confirmação explícita de que não há, grave o mesmo valor no Worker e no Render |
| `Worker refused ...` com outro status | Versões diferentes do Worker e do Render, ou `V3_WORKER_URL` errada | Confira a variável e o último deploy dos dois |
| `Delivery of run ... ended: not_active` com o run ainda ativo no `run_status` | O Render recebeu `404` ao chamar o Worker. Pode ser `V3_WORKER_URL` com outro endereço, ou o run ainda não estava admitido naquele horário | Compare o projeto, o run e o horário do log com `v3.run.admitted` no Worker e confira a variável |
| `Worker did not answer ... HTTP 500` | `V3_ORCHESTRATOR_TOKEN` ausente, inválido ou repetido no Worker, ou outro erro no Worker | Procure `v3.orchestrator_auth_not_configured` no log do Worker: `reason` diz o que corrigir. **Antes de gravar o token no Worker**, pergunte ao responsável pelo fluxo se há uma pausa, porque a parada total o remove de propósito. Se houver, não o grave e siga "Religar", na seção 6. Se o log não aparecer, procure o erro no mesmo horário |
| `Worker did not answer ...` com outro motivo | Worker indisponível ou `V3_WORKER_URL` errada | Confira a variável e o estado do Worker |
| `Delivery of run ... failed` com erro de PostgreSQL ou `PoolTimeout` | Banco indisponível | Seção "Supabase pausado" |

**Depois de corrigir**, veja o `run_status`. Siga pela resposta:

- **`succeeded`**: o run original já concluiu. **Não inicie outro**, porque ele geraria e cobraria de novo. Confira o `output` com `collect_artifacts`; se ele não estiver na lista, siga "`output` fora da lista" (seção 5, item 3) antes de decidir por outro run.
- **`not_found`, `queued`, `running` ou `checkpointed`**: siga "Antes de repetir um `start_run`", na seção 5. Em `not_found` e `queued`, isso inclui refazer as checagens de travas e de espaço.
- **`failed` ou `cancelled`**: só inicie outro, com os dois IDs novos, se o resultado ainda for necessário e as condições da seção 5 permitirem.

O problema só está resolvido quando o run original, ou o que o substituiu, termina em `succeeded`.

Esperar não resolve erro de token nem de configuração. O cron passa nos minutos **7 e 37 de cada hora** e trata até 3 runs por vez, só sem etapa em andamento:

- parado há mais de 5 minutos: reenvia ao Render;
- não admitido há mais de 10 minutos: pode encerrar com `admission_interrupted`;
- 2 horas após a admissão: pode encerrar com `deadline_exceeded`. Uma chamada `resume` do Render depois desse prazo também decide esse resultado, se não houver etapa em andamento e se o checkpoint informado for o atual, mas o run pode ficar em `closing` até outra chamada ou o cron publicar `failed`.

Esses prazos dizem quando o run **pode** ser encerrado, não quando será.

### Supabase pausado

- **Sintoma**: os runs não avançam e o log do Render mostra erro de PostgreSQL ou `PoolTimeout`. O `/health` pode continuar em `200`, porque não consulta o banco; se o serviço reiniciar com o banco pausado, ele não sobe. Na verificação diária, um aviso `orchestrator_unavailable` pode aparecer em `notices` na ferramenta `list_operator_actions`. Cada aviso está explicado em [`infra/README.md`](../infra/README.md).
- **Ação**:
  1. Reative o projeto no painel do Supabase e espere ele ficar disponível.
  2. Se o serviço não tiver subido enquanto o banco estava pausado, reinicie-o no Render.
  3. Confira o `/health` e siga "O run não avança" para os runs pendentes.

### Orçamento esgotado

- **Sintoma** (`src/services/runs.ts`): `start_run` responde `conflict` com `reason: "no_route"`, ou o run termina em `failed` com `failure_code` igual a `budget_exceeded`. `no_route` sozinho não prova falta de saldo: também ocorre com agente desativado, com estimativa ausente ou acima dos limites por run da política, ou com o provedor temporariamente bloqueado por falhas.
- **Atenção**: `route_agent` compara o saldo com `estimates`, não com a reserva do run (tabela da seção 1), que é o dobro. Ele pode responder `selected` e o run ainda falhar.
- **Antes de aumentar, confirme a falta de saldo** com a consulta do total comprometido (seção 5, item 4). Ela traz o projeto `mandeta-devflow-v3-operation`: **troque pelo projeto do incidente** e compare com o `remainingBudget` desse mesmo projeto. **Risco:** aumentar sem confirmar não corrige as outras causas e ainda autoriza mais gasto. Confira nas **duas** medidas, tokens e custo:
  - **`budget_exceeded`**: falta saldo se ele for menor que a reserva do run em qualquer uma delas.
  - **`no_route`**: primeiro, veja se a estimativa do agente em `estimates` cabe nos limites por run da política (`maxTokensPerRun` e `maxCostUsdMicrosPerRun`). Se não couber, aumentar o saldo não resolve: corrija a estimativa ou a política. Se couber, falta saldo se ele for menor que a estimativa em qualquer uma delas, ou se o saldo de tokens for zero (`src/services/agent-router.ts`). Para o run ser admitido, o saldo também precisa cobrir a reserva.
  - **Se não falta saldo**, não aumente: em `no_route`, procure as outras causas; em `budget_exceeded`, o saldo pode ter voltado depois da falha.
  - **Se falta**, veja se há reserva sem fechar (`outcome` vazio): ela pode devolver parte do saldo ao fechar ou vencer. Se `expires_at` estiver vencendo agora, repita a consulta alguns segundos depois, antes de decidir.
- **Ação, só com a falta de saldo confirmada**: aumente `projects.<slug>.remainingBudget` em `V3_ROUTING_CONFIG`, por PR. O valor é o limite total acumulado e não se renova. Depois do deploy, confira as condições de "Antes de iniciar qualquer run" (seção 5) e só então inicie outro run, com `runId` e `requestId` novos. Aumentar o limite não retira nenhuma trava.

### Cota de artefatos cheia

- **Sintoma**: o run termina em `failed` com `failure_code` igual a `artifact_quota_exceeded`. Se a falta de espaço aparecer só na terceira tentativa de gravação, o código é `artifact_write_failed`: procure `v3.run.write_failed` com `reason: "quota_exceeded"` no log do Worker (`src/services/run-steps.ts`).
- **A cota é global**: 9.000.000.000 bytes somando todos os projetos e runs (`src/services/artifacts.ts`). O que ocupa o espaço pode estar em **outros** runs, não no que falhou. Total em uso:

  ```bash
  npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT accounted_bytes FROM v3_artifact_quota"
  ```

**1. Libere primeiro o que não está ativo, em todos os runs.** Veja quanto há de cada tipo:

```bash
npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT CASE WHEN retired_at IS NOT NULL THEN 'retirada' WHEN reserved_at <= (unixepoch() - 3600) * 1000 THEN 'incerta' ELSE 'incerta recente' END AS tipo, COUNT(*) AS versoes, SUM(stored_bytes + reserved_bytes) AS bytes FROM v3_artifact_usage WHERE retired_at IS NOT NULL OR reservation_id IS NOT NULL GROUP BY tipo"
```

- **`retirada`**: versão excluída ou substituída que ainda ocupa espaço. Chame `manage_artifacts` para o projeto e o run da linha e repita enquanto a resposta trouxer `more: true`:

  ```json
  { "project_slug": "<projeto>", "run_id": "<run>", "action": "release" }
  ```

  Runs com versões retiradas:

  ```bash
  npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT run_key, COUNT(*) AS versoes, SUM(stored_bytes + reserved_bytes) AS bytes FROM v3_artifact_usage WHERE retired_at IS NOT NULL GROUP BY run_key ORDER BY bytes DESC, run_key LIMIT 50 OFFSET 0"
  ```

- **`incerta`**: gravação sem confirmação há mais de 1 hora, que continua reservando espaço. `release` não age sobre ela. Use `reconcile` no artefato da linha:

  ```json
  { "project_slug": "<projeto>", "run_id": "<run>", "action": "reconcile", "artifact_id": "<artefato>" }
  ```

  Na resposta, `released` conta o que foi liberado, inclusive versões retiradas do mesmo artefato; `settled`, as gravações que existiam no R2 e viraram a versão ativa, que continua ocupando espaço e aposenta a versão anterior; `pending`, as que ainda não puderam ser resolvidas. Cada chamada trata até 10 versões: repita enquanto o artefato aparecer na lista abaixo. Se a resposta trouxer só `pending`, sem avanço, espere alguns minutos antes de tentar de novo.

  ```bash
  npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT run_key, artifact_id, COUNT(*) AS versoes, SUM(reserved_bytes) AS bytes FROM v3_artifact_usage WHERE reservation_id IS NOT NULL AND retired_at IS NULL AND reserved_at <= (unixepoch() - 3600) * 1000 GROUP BY run_key, artifact_id ORDER BY bytes DESC, run_key, artifact_id LIMIT 50 OFFSET 0"
  ```

- **`incerta recente`**: tem menos de 1 hora e pode ser uma gravação em andamento. Ainda não há o que fazer: espere ela completar 1 hora.

`run_key` tem o formato `v3/<projeto>/<run>/`. Cada lista mostra 50 linhas; para ver as seguintes, troque `OFFSET 0` por `OFFSET 50`, `OFFSET 100` e assim por diante, até vir uma página vazia. Depois de liberar algo, recomece do `OFFSET 0`, porque a ordem muda.

O cron faz o mesmo de hora em hora, em lotes. Não altere essas linhas direto no D1.

**2. Teste se ainda cabe um documento.** A cota cobra o tamanho real do documento, em geral poucos KB, e não o teto de 10 MiB por artefato. Por isso, pouco espaço livre pode bastar.

1. Rode a **consulta de espaço**, que lê o espaço livre e as pendências no mesmo instante, e anote `livres`:

   ```bash
   npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT 9000000000 - accounted_bytes AS livres, (SELECT COUNT(*) FROM v3_artifact_usage WHERE retired_at IS NOT NULL OR reservation_id IS NOT NULL) AS pendencias FROM v3_artifact_quota"
   ```

   `pendencias` soma `retirada`, `incerta` e `incerta recente`. Só as versões `retirada` liberam espaço com certeza; uma `incerta` pode ser confirmada e continuar ocupando.
2. Siga pelo resultado, **antes de iniciar qualquer run**:

   | Resultado | O que fazer |
   |---|---|
   | `pendencias` maior que zero | Não teste ainda: volte ao passo 1 desta seção. Se for `incerta recente`, espere completar 1 hora e use `reconcile` |
   | `livres` zero, sem pendências | **Não teste**: o run geraria o texto, cobraria e só então falharia ao gravar. Artefatos ativos ocupam toda a cota. Siga para "Sem espaço", abaixo |
   | `livres` maior que zero, sem pendências | Se `V3_RUNS_ENABLED` ou o kill switch do projeto estiver bloqueando runs, **deixe o teste para quando a trava for retirada**: não a retire só para testar. Sem trava, siga conforme o motivo que trouxe você aqui. **Repetição de um `start_run` em `not_found` ou `queued`:** volte a "Antes de repetir um `start_run`" (seção 5), com os mesmos IDs. **Run que terminou em `failed` por cota, ou teste novo:** inicie logo em seguida um run com `runId` e `requestId` novos (seção 5), porque o run que falhou não continua. Cada teste gasta orçamento e conta no limite de 10 runs por dia |

3. Se o teste terminar em `succeeded`, **pare aqui: não exclua nada**.
4. Se ele falhar por cota, volte ao item 1 e refaça o teste **uma vez**, só se a consulta permitir. Se falhar de novo, pare de testar, porque cada tentativa é cobrada, e siga para "Sem espaço".

**Sem espaço:** decida entre deixar o fluxo sem gravar por enquanto e abrir espaço pelo passo 3. Nenhum dos dois exige mudar `V3_RUNS_ENABLED` nem kill switch. Enquanto isso, os runs de outros clientes também podem falhar por cota, dentro do limite diário e do orçamento. **Um teste que falhou não prova que é preciso excluir**, mesmo com `livres` igual antes e depois: outra gravação pode ter ocupado o espaço só naquele momento, ou o documento pode ser maior que o saldo.

Se uma pendência não se resolver, procure `v3.artifacts.settle_failed` ou `v3.artifacts.release_failed` no log do Worker. É uma falha a corrigir, não um motivo para excluir.

**3. Se decidir abrir espaço, exclua só artefatos ativos dispensáveis e já copiados.** A exclusão não tem volta, e nem a cota cheia nem um teste que falhou bastam para autorizá-la. Só exclua um artefato se as **duas** condições valerem:

- o responsável pelo projeto confirmou que o artefato pode sair do DevFlow;
- existe uma cópia conferida dele fora do bucket, feita no item 3 abaixo.

Se faltar uma delas, não exclua: o fluxo fica sem gravar até haver espaço, e nada se perde.

Esta consulta lista os runs que mais ocupam espaço, sem os que ainda estão ativos, com o `request_id` de cada um (para ver mais linhas, aumente o `OFFSET`):

```bash
npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT u.run_key, r.request_id, datetime(r.finished_at / 1000, 'unixepoch') AS terminou_utc, COUNT(*) AS artefatos, SUM(u.stored_bytes) AS bytes FROM v3_artifact_usage u JOIN v3_runs r ON u.run_key = 'v3/' || r.project_id || '/' || r.run_id || '/' WHERE u.reservation_id IS NULL AND u.retired_at IS NULL AND r.finished_at IS NOT NULL GROUP BY u.run_key ORDER BY bytes DESC, u.run_key LIMIT 50 OFFSET 0"
```

`run_status` e `collect_artifacts` exigem `requestId`: use o `request_id` da linha. A lista traz só runs registrados e terminados. Um artefato sem run em `v3_runs` não é esperado, porque só os runs gravam artefatos: se encontrar um, não o exclua por este guia e investigue a origem.

1. Confirme o projeto e o run com `collect_artifacts` e leia a lista inteira, seguindo `nextCursor`.
2. Confirme em `run_status` que o run já terminou. Depois, veja todas as versões dele, inclusive as gravações incertas recentes:

   ```bash
   npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT artifact_id, object_key, CASE WHEN retired_at IS NOT NULL THEN 'retirada' WHEN reservation_id IS NOT NULL THEN 'incerta' ELSE 'ativa' END AS situacao FROM v3_artifact_usage WHERE run_key = 'v3/<projeto>/<run>/'"
   ```

   Se houver alguma `incerta`, resolva com `reconcile` antes de excluir, porque a exclusão também a remove.
3. Copie **todos** os artefatos que vai excluir, porque `collect_artifacts` não devolve o conteúdo. Descubra as chaves, **anote cada `object_key`** e baixe cada objeto para um arquivo próprio:

   ```bash
   npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT artifact_id, object_key, stored_bytes FROM v3_artifact_usage WHERE run_key = 'v3/<projeto>/<run>/' AND reservation_id IS NULL AND retired_at IS NULL"
   npx wrangler r2 object get "mandeta-devflow-v3-artifacts/<object_key>" --remote --file <arquivo>
   ```

   Em cada arquivo, confira que o tamanho em bytes é igual a `stored_bytes` e que o conteúdo abre. Guarde as cópias em um local permanente e privado, nunca neste repositório, que é público.
4. **Imediatamente antes de cada exclusão**, rode de novo a consulta de versões do item 2 acima e a consulta de espaço do passo 2. Só exclua se todas as linhas `ativa` do alvo tiverem a `object_key` que você copiou, se não houver nenhuma `incerta` no alvo e se `pendencias` for zero. Senão, volte ao item 2 ou ao passo 1 desta seção. Se `livres` for maior que o valor anotado, não exclua: refaça o passo 2, porque talvez já caiba.
5. Exclua o mínimo. Se souber o tamanho do próximo documento, escolha o menor alvo que cubra o que falta; se não, exclua um alvo por vez. Depois de cada exclusão, refaça o passo 2 desde o início. `delete_artifact` remove um artefato. `delete_run` remove **todos os artefatos do run**, mas mantém o registro do run:

   ```json
   { "project_slug": "<projeto>", "run_id": "<run>", "action": "delete_artifact", "artifact_id": "output", "confirm": true }
   ```

**4. Depois de excluir, não repita a exclusão às cegas.** Repetir apaga também o que foi gravado depois.

| Resposta | O que fazer |
|---|---|
| `more: false` | Terminou |
| `more: true` ou erro `release_unconfirmed` | Continue com `action: "release"` no mesmo projeto e run, até `more: false` |
| Resposta perdida ou outro erro | Confira o que restou, como abaixo, antes de decidir |

Repita a consulta de todas as versões do run (item 2 do passo 3) e compare com as chaves anotadas.

Em `delete_run`, o alvo são todas as linhas; em `delete_artifact`, as do artefato excluído. Decida **nesta ordem**:

1. **Há alguma linha `incerta` no alvo:** o resultado é indeterminado, mesmo sem linha `ativa`. Não repita a exclusão, porque ela apagaria também essa gravação. Use `reconcile` no artefato, esperando completar 1 hora se for preciso, e consulte de novo.
2. **Nenhuma linha `ativa` nem `incerta`:** não resta nada a excluir. Se houver linhas `retirada`, continue com `release`.
3. **Alguma linha `ativa` com `object_key` que você não anotou:** é uma versão nova. Não repita. Volte ao item 2 do passo 3, guarde o conteúdo novo e decida outra vez o que excluir.
4. **Todas as linhas `ativa` têm `object_key` anotada:** a exclusão não foi aplicada a elas. Confirme o alvo e o backup e só então exclua de novo.

**Não apague objetos direto no R2** nem crie regras de expiração no bucket. Os objetos vazios que ficam são marcadores permanentes, que impedem uma gravação atrasada de reaparecer (`README.md`).

**Expiração automática:** `V3_ARTIFACT_RETENTION_DAYS` (1 a 3650 dias) vem desligada porque **exclui artefatos ativos de todos os projetos, sem volta** ([ADR-007](adr/ADR-007-artifact-retention.md)). Não a ligue como solução rápida para a cota.
