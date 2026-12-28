# Runbook: agentes em nuvem (piloto Hermes + Nemotron)

Como operar, checar a saúde, pausar e reverter os agentes em nuvem que trabalham no DevFlow Cloud pelo MCP remoto. O piloto é o projeto `cloud-agents-nemotron-pilot`, com o agente `hermes` (Hermes Agent v1.0.0 usando o modelo `nvidia/nemotron-3.5-super-vl-120b-a12b` via NVIDIA NIM).

Tudo o que está marcado como **operador** exige uma credencial de operador: o bearer `MCP_AUTH_TOKEN` ou uma sessão autenticada pelo Cloudflare Access. Credenciais de agente não podem chamar essas operações (`src/mcp/access.ts`, `OPERATOR_TOOLS`).

## 1. Como o Hermes roda hoje

| Caminho | Estado | Onde |
|---|---|---|
| Runner do GitHub Actions | **Ativo.** Workflow manual `Hermes agent run`, só a partir da `main` | `.github/workflows/hermes-agent-run.yml` |
| Cloudflare Worker + Container | **Não publicado.** Containers exige o plano Workers Paid | `cloud-agents/hermes/`, `.github/workflows/deploy-hermes.yml` |

Cada execução faz um único turno do `hermes -z`, com um prompt fixo ([`buildPrompt`](../cloud-agents/hermes/src/policy.ts)). Esse turno assume uma tarefa (`claim_task` como `agent=hermes`), lê o contexto, comita numa branch `hermes/<projeto>-<seq>`, abre o PR e chama `complete_task` com `REVIEW` (ou `BLOCKED`). A config do Hermes só expõe ao modelo as tools de `ALLOWED_MCP_TOOLS` (`cloud-agents/hermes/hermes-config.yaml` e `src/policy.ts`): `claim_task`, `project_status`, `get_context_pack`, `get_tree`, `get_file`, `list_pull_requests`, `heartbeat_task`, `create_branch`, `commit_files`, `open_pull_request` e `complete_task`. Só uma execução roda por vez; uma nova espera a atual terminar.

**Essa lista é uma trava do cliente, não do servidor.** O servidor aceita do token `hermes` qualquer tool que não seja de operador, desde que ele aja só como a própria família. Isso inclui escritas como `handoff_task`, `save_memory` e `comment_pr`, cada uma sujeita às próprias regras (`src/mcp/access.ts`). Quem tiver o token pode usá-las fora do Hermes. O servidor trava, para qualquer token de agente, as três tools de escrita Git (`create_branch`, `commit_files`, `open_pull_request`) fora da branch `<família>/<projeto>-<seq>` de uma tarefa que ele detém agora, e PR com base diferente da branch padrão; para todos, trava a branch padrão e `.github/`. Como o `hermes` está em `probation`, toda entrega dele vai para `REVIEW` de outra família, e o servidor só aceita esse `REVIEW` com o PR aberto da própria branch da tarefa, no mesmo repositório e contra a branch padrão. `complete_task` de agente exige lease válido. Essas travas não cobrem `comment_pr`, `save_memory` nem `handoff_task`.

**Risco residual:** o lease é conferido imediatamente antes de cada tool. Se ele vencer enquanto `commit_files` ou `open_pull_request` ainda conversam com o GitHub, essa chamada termina. O efeito fica restrito à branch da própria tarefa, e o `complete_task` seguinte é recusado até um novo `claim_task`.

Diferença de segurança entre os dois caminhos:
- **Runner:** não tem proxy de saída. O token `hermes` e a chave NIM ficam dentro do container, e a lista de tools é aplicada apenas pela config do Hermes. Uma injeção de prompt ou um vazamento do token pode chegar às escritas de agente descritas acima.
- **Worker:** o proxy inspeciona o corpo das chamadas MCP e só deixa passar as tools da lista, com branch `hermes/<projeto>-<seq>` do projeto configurado, `open_pull_request` sem `base` e `complete_task` só em `REVIEW` (com `pr_url`) ou `BLOCKED`; o container só recebe placeholders. É o caminho preferido assim que o plano permitir.

Credenciais:
- **Runner:** secrets do repositório `DEVFLOW_MCP_URL`, `HERMES_DEVFLOW_TOKEN` e `HERMES_NVIDIA_API_KEY`.
- **Worker:** secrets do Worker `DEVFLOW_MCP_URL`, `DEVFLOW_AGENT_TOKEN`, `NVIDIA_API_KEY` e `RUN_TOKEN`.
- **DevFlow Cloud:** o token do `hermes` fica no secret `MCP_AGENT_TOKENS`, mapeando a família para o token. Cada token precisa ter pelo menos 32 caracteres e ser diferente de todos os outros bearers, inclusive `MCP_AUTH_TOKEN` e `MCP_READ_ONLY_TOKEN`. Se houver qualquer erro nesse JSON, **toda** autenticação por bearer passa a responder 500 `auth_not_configured`, inclusive a do operador. Requisições autenticadas pelo Cloudflare Access, sem o cabeçalho `Authorization`, seguem outro caminho (`src/auth.ts`, `authenticate`).
- **Autoria humana:** o `command` chamado pelo operador sem `agent` grava como autor `Operator`, com maiúscula. Nenhuma chave de `MCP_AGENT_TOKENS` pode ter maiúscula (uma chave assim invalida o JSON inteiro e derruba toda autenticação por bearer), então nenhuma credencial de agente consegue gravar esse autor: o servidor recusa com `forbidden` em `save_memory` e `command`. Famílias `operator`, `human` ou `user` em minúsculas continuam aceitas e não se confundem com ele. Memórias antigas com autor `user` podem ter sido gravadas pelo operador: ao auditar, não as atribua a uma família `user`.

## 2. Healthcheck

Rode na ordem. Se algum passo falhar, pare e vá para a seção 4.

1. **Disponibilidade e autenticação do DevFlow Cloud**
   - Com qualquer cliente MCP autenticado, chame `project_status(project_slug="cloud-agents-nemotron-pilot")`. A resposta precisa ser JSON com `tasks`.
   - Se aparecer 500 `auth_not_configured`, rode `wrangler tail` no Worker raiz e leia o motivo **antes** de mexer em qualquer secret. A causa pode estar no `MCP_AGENT_TOKENS`, no `MCP_AUTH_TOKEN`, no `MCP_READ_ONLY_TOKEN` (por exemplo, curto demais ou repetido), na configuração do Cloudflare Access ou na variável `ALLOWED_USER_EMAIL`, que o servidor valida antes de qualquer autenticação (`src/auth.ts`, `authenticate`).
2. **Perfil do agente:** chame `list_agent_profiles` e confira a entrada `agentId: "hermes"`.
   - `tier` deve ser `probation` enquanto durar o piloto.
   - `quotaStatus` deve ser `available`.
   - `routingEnabled` deve ser `false` enquanto o roteamento automático não for aprovado (seção 3.1).
3. **NIM com tool calling:** com `NVIDIA_API_KEY` e `DEVFLOW_MCP_TOKEN` no ambiente do processo, rode `python scripts/verify_nemotron_mcp.py`.
   - Um HTTP 200 sozinho **não** basta. O script exige `finish_reason == "tool_calls"`, exatamente um `tool_call` do tipo `function`, com `name == "get_weather"` e argumentos JSON iguais a `{"city": "Sao Paulo"}`.
   - Ele também exige o handshake MCP (`initialize`, `notifications/initialized` e `tools/list` contendo `project_status`).
   - Só para o modelo, sem chave local: `gh workflow run hermes-agent-run.yml --ref <branch>`. O job `check-model` faz a mesma chamada com a chave do repositório, antes de cada turno e também em branches; o turno do Hermes só roda a partir de `main`.
   - HTTP 404 quer dizer que a conta da NVIDIA não pode usar o modelo, mesmo que ele apareça no catálogo: troque `model.default` em `cloud-agents/hermes/hermes-config.yaml`. HTTP 401 ou 403 é chave recusada.
   - O resultado esperado é `NVIDIA NIM: PASS` e `DevFlow Cloud MCP: PASS`, com exit 0.
4. **Turno ponta a ponta:** atribua ao `hermes` uma tarefa light de teste e rode `gh workflow run hermes-agent-run.yml --ref main -f task=<seq>`. Para uma tarefa de outro projeto, acrescente `-f project=<slug>`; o slug é validado antes da execução.
   - O log do passo "Run one Hermes turn" precisa mostrar `DELIVERED <seq> <pr_url>`.
   - `project_status` precisa mostrar a tarefa em `REVIEW` com `implementedBy: "hermes"`, e o PR precisa vir da branch `hermes/<projeto>-<seq>` da tarefa contra `main`. O relatório cita o `verify` da tarefa e diz que o Hermes não o executou.
   - Outra família revisa com `review_task`; com CI verde, o merge é automático para o SHA aprovado.
   - `BLOCKED ...`, `NO_TASK ...` ou exit diferente de 0 contam como falha do turno.
   - Se o turno parar no meio (por exemplo, o prazo de 30 minutos do job), a tarefa fica `IN_PROGRESS` até o lease vencer. Limpe a tarefa de teste para não deixar o lease aberto até expirar: `update_task(project_slug=..., task=<seq>, assignee="claude", reset=true)`. O reset deixa a tarefa PENDING e sem claim. Para concluí-la com a evidência, faça primeiro `claim_task(project_slug=..., agent="claude", task=<seq>)` e só depois `complete_task` como `claude`; sem o claim, `complete_task` responde `conflict`. Também dá para deixá-la PENDING para o próximo healthcheck.
5. **Só no caminho Worker:** confira estes três sinais.
   - `GET /health` responde `{"ok":true}`.
   - Em `wrangler tail`, só aparecem `outbound.allowed` para o host do NIM e para o host do `DEVFLOW_MCP_URL`.
   - Qualquer `outbound.denied` é investigado e anotado no relatório.

### 2.1 Migração para branches de tarefa

Desde a trava de branches por tarefa, as tools Git do MCP só aceitam, para tokens de agente, a branch `<família>/<projeto>-<seq>` de uma tarefa que a família detém. Para entregas que já estavam em andamento:

1. **Tarefa em `IN_PROGRESS` com branch em outro formato** (por exemplo `copilot/task-1-...` ou `feat/...`):
   - **Agente `heavy` que faz push pelo próprio git** (codex): nada muda. A trava vale só para as tools Git do MCP.
   - **Agente em `probation`** (copilot, hermes): o `REVIEW` exige o PR da branch nova. Crie `<família>/<projeto>-<seq>` a partir da branch antiga, abra o PR dela contra `main` e feche o PR antigo com um comentário apontando o novo. Depois chame `complete_task` com o PR novo.
2. **Tarefa em `REVIEW` com PR de branch antiga:** a revisão segue no PR registrado. Se voltar com `CHANGES_REQUESTED`, a correção vai para a branch nova, como no passo 1.
3. **Lease vencido:** chame `claim_task` de novo antes de escrever ou concluir. Se outro agente recebeu a tarefa, o handoff registra o último checkpoint.

## 3. Critérios: piloto e níveis do DevFlow

São duas coisas distintas. Não confunda a aprovação do piloto com o nível da família no DevFlow.

### 3.1 Critérios do piloto (decisão do operador)

Para liberar o roteamento automático (`routing_enabled=true`) do `hermes`, **todos** os critérios abaixo precisam valer:
- pelo menos 10 turnos ponta a ponta (seção 2, passo 4) em dias diferentes, todos com `DELIVERED`, PR aprovado por outra família e sem tarefa presa em lease expirado;
- nenhum vazamento de segredo em logs, PRs ou relatórios;
- nenhum `outbound.denied` sem explicação, no caminho Worker;
- nenhuma escrita do `hermes` fora do ciclo de entrega (`claim_task`, `heartbeat_task`, `create_branch`, `commit_files`, `open_pull_request` e `complete_task` com `REVIEW` ou `BLOCKED`). O servidor já recusa escrita Git fora da branch de uma tarefa que o `hermes` detém, PR contra outra base, `REVIEW` sem o PR da tarefa, a branch padrão e `.github/`, mas **não há prova completa** do resto, porque aceita outras escritas de agente do token `hermes` (por exemplo `save_memory` ou `comment_pr`).
  - Os indícios a conferir são: tarefas com `implementedBy`, `reviewer` ou handoff igual a `hermes` em todos os projetos (seção 4.3, passo 4); memórias novas em `query_memory`; e, no caminho Worker, `outbound.denied` ou corpo MCP recusado.
  - Ausência de indício não prova ausência de escrita. Até o Worker estar no ar, trate o token `hermes` como capaz de qualquer escrita de agente.

Cumprir esses critérios **não muda o nível**. O nível segue a seção 3.2.

### 3.2 Níveis do DevFlow (`heavy`, `light`, `probation`)

- Há só três níveis: `heavy` (tarefas pesadas, revisa e divide), `light` (só tarefas light) e `probation` (só tarefas light, e toda entrega vai para REVIEW). Não existe nível "ativo".
- Uma família sem perfil fica em `probation`. O `hermes` está em `probation`.
- A promoção **nunca é automática**. `agent_stats` só marca `eligibleForPromotion` quando há **pelo menos 10 tarefas revisadas desde a última mudança de nível** (`tier_set_at`) **e** pelo menos **80% delas aprovadas na primeira rodada** (`src/services/stats.ts`, `MIN_REVIEWED_FOR_TIER_CHANGE` e `PROMOTION_MIN_RATE`).
- Quem aplica a promoção é o **operador**, com `set_agent_tier(agent_id="hermes", tier="light")`, e só depois de conferir `agent_stats(agent="hermes")`.
  - Na conferência, use `eligibleForPromotion`, `reviewedSinceTierSet` e `firstRoundSinceTierSet`.
  - **Não** use `firstRoundApprovalRate` nem `tasksReviewed`: esses dois cobrem o histórico inteiro, não só o período desde a última mudança de nível.
- O rebaixamento automático vale **só para famílias `light`**. Quando há pelo menos 10 tarefas revisadas desde a última mudança e a aprovação na primeira rodada fica abaixo de 50% (`DEMOTION_BELOW_RATE`), uma família `light` cai para `probation`.
- Uma família `heavy` nessa situação **não** é rebaixada. Ela só recebe a marcação `belowDemotionThreshold` e o log `stats.heavy_below_threshold`, e o operador decide se muda o nível com `set_agent_tier` (`src/services/stats.ts`, `enforceDemotion`).
- Toda mudança de nível reinicia a contagem, porque só contam as revisões posteriores a `tier_set_at`.
- No piloto, `claim_task` é a **única operação de escrita** que a config do Hermes expõe ao modelo. As outras duas tools dele, `project_status` e `get_context_pack`, são só de leitura. O servidor não impõe esse limite (seção 1). Enquanto essa config valer, ele não entrega trabalho para revisão, então nunca vai acumular as 10 revisões. Promover o `hermes` exige primeiro uma decisão de produto que amplie as tools dele.

### 3.3 Pausa ou reversão imediata

Pause na hora (seção 4) quando acontecer qualquer um destes casos:
- `NO_TASK`, ou falha de tool calling, em 2 turnos seguidos com uma tarefa válida atribuída;
- 401 ou 403 no MCP com o token `hermes`, ou um 500 `auth_not_configured`;
- lease expirando em loop, com a mesma tarefa reivindicada e abandonada;
- qualquer tentativa do `hermes` de chamar uma tool fora da lista permitida, ou qualquer `outbound.denied` inesperado;
- suspeita de vazamento do token `hermes` ou da chave NIM;
- custo do NIM acima do teto que o operador definiu.

## 4. Pausar e reverter

Os passos vão do mais leve ao mais forte. Pare quando o problema estiver contido.

**Com suspeita de vazamento do token `hermes`, a ordem muda:** faça 4.1 e, logo em seguida, **4.4** (revogar e confirmar o 401). Só depois faça 4.2 e 4.3. Enquanto o token valer, quem o tiver pode reivindicar uma tarefa sem dono pelo número, mesmo depois de a consulta da seção 4.3 voltar vazia. Feche a apuração com a consulta de indícios de escrita da seção 4.4, passo 5.

### 4.1 Parar novas execuções

- **Runner:** `gh workflow disable hermes-agent-run.yml`. Para cancelar uma execução em andamento, use `gh run cancel <id>`.
- **Worker:** não exponha o `RUN_TOKEN`. Para cortar de vez, troque o secret com `wrangler secret put RUN_TOKEN` usando um valor novo que não é compartilhado com ninguém, ou volte a versão com `wrangler rollback`.

### 4.2 Tirar o agente do roteamento (operador)

`configure_agent_profile` sobrescreve `display_name` e `capabilities` em toda chamada. Por isso, envie os valores **atuais** lidos em `list_agent_profiles`. Os campos `routing_enabled`, `max_context_tokens` e `priority_order` são opcionais e ficam como estão quando omitidos (`src/services/rebalancer.ts`, `configureAgentProfile`).

1. Chame `list_agent_profiles` e copie `displayName` e `capabilities` da entrada `hermes`. Hoje: `"Hermes Agent"`, `["docs","test"]`.
2. Chame `configure_agent_profile` com esses valores e o roteamento desligado:
   ```json
   {"agent_id": "hermes", "display_name": "Hermes Agent", "capabilities": ["docs", "test"], "routing_enabled": false}
   ```
3. Confirme em `list_agent_profiles` que `hermes` está com `routingEnabled: false` e com o mesmo `displayName` e as mesmas `capabilities` de antes.

`routing_enabled=false` só tira o agente do roteamento automático (`rebalance_tasks` e recomendações). **Não** impede o `hermes` de chamar `claim_task` numa tarefa atribuída diretamente a ele. Para impedir isso, use as seções 4.3 e 4.4.

### 4.3 Devolver as tarefas (operador)

1. Chame `set_agent_quota(agent_id="hermes", quota_status="exhausted", rebalance=true)`. Isso tenta mover para outras famílias as tarefas PENDING e BLOCKED do `hermes`.
2. **Confira o resultado do rebalanceamento.** Ele não move:
   - tarefas sem destino elegível, que aparecem em `rebalance.unassignable`;
   - tarefas-pai de um `split_task` com subtarefas abertas, que ficam com quem dividiu até as filhas fecharem.

   Reatribua cada uma que sobrar com `update_task(project_slug=..., task=<seq>, assignee="<família>")`.
3. Tarefas `IN_PROGRESS` com `claimedBy: "hermes"` também não são movidas. Faça `update_task(project_slug=..., task=<seq>, assignee="<família>", reset=true)` e avise a família que recebeu a tarefa.
4. Confirme que nenhuma tarefa **aberta** ficou com a família `hermes`. Aberta quer dizer qualquer status diferente de `COMPLETE`, porque tarefas COMPLETE guardam a atribuição no histórico e não contam.
   - O rebalanceamento age por **família** e em **todos os projetos**. Uma tarefa de `hermes:teste` ou `hermes.x` conta como do `hermes`.
   - `project_status` mostra um projeto só, e a lista interna de projetos traz no máximo os 50 mais recentes (`MAX_LISTED_PROJECTS`). Nenhum dos dois serve de inventário completo.
   - Use esta consulta só de leitura no D1, que cobre todos os projetos e confere `assignee` e `claimed_by` pela família:
     ```powershell
     npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT p.slug, t.seq_num, t.status, t.assignee, t.claimed_by FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.status <> 'COMPLETE' AND (t.assignee = 'hermes' OR t.assignee GLOB 'hermes:*' OR t.assignee GLOB 'hermes.*' OR t.claimed_by = 'hermes' OR t.claimed_by GLOB 'hermes:*' OR t.claimed_by GLOB 'hermes.*')"
     ```
   - O resultado esperado é nenhuma linha.
   - A consulta usa `GLOB`, que diferencia maiúsculas de minúsculas, como o servidor. Com `LIKE`, o SQLite ignoraria a diferença e uma tarefa de `Hermes:x`, que é de outra família, entraria no resultado.

A cota `exhausted` **não** bloqueia `claim_task`; ela só tira o agente do roteamento. Esvaziar as atribuições também não basta para impedir claims:
- uma tarefa elegível que continue atribuída ao `hermes` ainda pode ser reivindicada por ele;
- uma chamada `claim_task` com `task=<seq>` também aceita tarefa **sem** `assignee` (`agentMatchesAssignee` em `src/services/workflow.ts`).

Para impedir **qualquer** claim novo com a credencial `hermes`, a revogação da seção 4.4 é obrigatória.

### 4.4 Revogar a credencial (corte definitivo)

1. Remova a chave `hermes` do JSON de `MCP_AGENT_TOKENS`.
   - **Se ainda sobrar alguma família,** regrave o secret no Worker raiz colando o JSON no prompt de `wrangler secret put MCP_AGENT_TOKENS`. Não passe o valor por pipe.
   - **Se o `hermes` era a única família,** não grave `{}`: o servidor rejeita o JSON vazio (`MCP_AGENT_TOKENS is empty`) e todas as chamadas com bearer passam a responder 500 `auth_not_configured`, inclusive as do operador. Nesse caso, apague o secret com `wrangler secret delete MCP_AGENT_TOKENS`.
2. Valide localmente **antes** de gravar, seguindo as regras de `parseAgentTokens` e `loadBearerSecrets` em `src/auth.ts`:
   - o JSON é um objeto, sem chave de família repetida;
   - cada chave é um id de família válido (`^[a-z0-9][a-z0-9_-]{0,63}$`): minúsculas, sem `:`, até 64 caracteres;
   - cada token é uma string com pelo menos 32 caracteres;
   - todos os bearers são distintos entre si. Isso inclui os tokens das famílias, o `MCP_AUTH_TOKEN` do operador e o `MCP_READ_ONLY_TOKEN`, se existir.

   Qualquer falha nessas regras faz toda autenticação por bearer, inclusive a do operador, responder 500 `auth_not_configured`.
3. Confirme assim:
   - `project_status` continua funcionando para o operador e para as outras famílias;
   - uma chamada direta ao MCP com o token antigo do `hermes` responde 401. Não use o runner para isso, porque ele pode estar desabilitado desde a seção 4.1. Faça a chamada **dentro do próprio PowerShell**, com `Invoke-WebRequest`. Não use `curl.exe`: o token iria para a linha de comando do processo, que ferramentas de auditoria e de monitoramento conseguem ler.
     ```powershell
     $t = Read-Host 'Token antigo do hermes' -AsSecureString; $p = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($t); try { $h = @{ Authorization = 'Bearer ' + [Runtime.InteropServices.Marshal]::PtrToStringBSTR($p); Accept = 'application/json, text/event-stream' }; try { $r = Invoke-WebRequest -UseBasicParsing -Method Post -Uri '<DEVFLOW_MCP_URL>' -Headers $h -ContentType 'application/json' -Body '{"jsonrpc":"2.0","id":1,"method":"ping"}'; [int]$r.StatusCode } catch { [int]$_.Exception.Response.StatusCode } } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p); Remove-Variable t, p, h -ErrorAction SilentlyContinue }
     ```
     O resultado esperado é `401`. O comando mostra só o status HTTP, nunca o token.
4. Apague o secret `HERMES_DEVFLOW_TOKEN` do repositório (`gh secret delete HERMES_DEVFLOW_TOKEN`) e, no caminho Worker, o `DEVFLOW_AGENT_TOKEN`.

5. **Indícios de escrita do `hermes`.** Rode as consultas abaixo, só de leitura, em todos os projetos e com a mesma comparação por família. Elas incluem tarefas COMPLETE, que a consulta da seção 4.3 ignora. Qualquer linha que você não esperava deve ser investigada.
   ```powershell
   npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT p.slug, t.seq_num, t.status, t.implemented_by, t.reviewer FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.implemented_by = 'hermes' OR t.implemented_by GLOB 'hermes:*' OR t.implemented_by GLOB 'hermes.*' OR t.reviewer = 'hermes' OR t.reviewer GLOB 'hermes:*' OR t.reviewer GLOB 'hermes.*'"
   ```
   ```powershell
   npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT h.task_id, h.from_agent, h.to_agent, h.created_at FROM task_handoffs h WHERE h.from_agent = 'hermes' OR h.from_agent GLOB 'hermes:*' OR h.from_agent GLOB 'hermes.*' OR h.to_agent = 'hermes' OR h.to_agent GLOB 'hermes:*' OR h.to_agent GLOB 'hermes.*'"
   ```
   ```powershell
   npx wrangler d1 execute mandeta-devflow-db --remote --command "SELECT m.id, m.project_id, m.category, m.created_at FROM memories m WHERE m.author_agent = 'hermes' OR m.author_agent GLOB 'hermes:*' OR m.author_agent GLOB 'hermes.*'"
   ```

Se houver suspeita de vazamento, faça também a revogação da chave NIM no painel da NVIDIA (build.nvidia.com) e a troca dos secrets que a guardam.

## 5. Segurança

- Nunca registre tokens, `NVIDIA_API_KEY`, `RUN_TOKEN` ou bearers do MCP em logs, PRs, relatórios ou memória do devflow.
- O token `hermes` é um token de agente. Nunca use o token de operador no runner ou no Worker.
- Mudanças de nível, de perfil e de secrets são do operador. Merges também são feitos pelo operador.

## 6. Credencial do operador agindo em nome de uma família (`on_behalf`)

Decisão do operador em 2026-12-16 (ADRs #46 e #47 do projeto `devflow-agent-identity`).

### 6.1 Regra

- As credenciais de operador (`MCP_AUTH_TOKEN` e Cloudflare Access) mantêm todas as tools.
- Quando a chamada nomeia um agente (`agent`, `from_agent` ou `author_agent`), ela só passa com `on_behalf: true` e `on_behalf_reason` não vazio (até 500 caracteres, sem credenciais; um motivo que contenha um dos tokens do próprio devflow, de operador, leitura ou agente, também é recusado, sem ecoar o valor; a checagem usa os tokens definidos que poderiam autenticar, com 32 caracteres ou mais e sem espaços, e funciona também numa instalação só com Cloudflare Access). Antes de gravar ou logar, o nome do agente (`agent`, `from_agent`, `author_agent`) precisa ter o formato de id de agente e não pode conter credencial nem um desses tokens. Isso vale em `claim_task`, `heartbeat_task`, `handoff_task`, `complete_task`, `split_task`, `review_task`, `acquire_file_lock`, `release_file_lock`, `save_memory`, `command` com `agent`, nas tools de skills e em `review_learning` (que segue exigindo token de agente mesmo com `on_behalf`). A lista fica em `ACTING_AGENT_ARGS`, em `src/mcp/access.ts`.
- Sem esses campos, a chamada recebe `forbidden` e nada muda.
- Com eles, o servidor grava a chamada em `operator_actions` (`migrations/0021_operator_actions.sql`) **antes** de executá-la. Se essa gravação falhar, a chamada é recusada. No fim, marca se a chamada deu certo; `succeeded` nulo significa desfecho desconhecido (por exemplo, o Worker parou no meio). Cada registro também gera o log `mcp.operator_action`, sem o motivo e só com ids (`projectId`), nunca com o `project_slug` recebido, porque um token colado por engano pode ter formato de slug. No `command`, esse log sai sem projeto; o escopo efetivo vem depois no log `mcp.operator_action_scope`, com o mesmo `id`. Um `command` não reconhecido fica com `succeeded` falso, porque nada rodou. No `review_task`, `succeeded` verdadeiro significa que o veredito foi gravado no devflow; se a publicação do comentário no GitHub falhar, a tool devolve `commentError` com o comentário completo e o release gate continua esperando até o operador publicá-lo.
- O projeto é resolvido como na execução: o slug sem espaços nas pontas. O `command` é gravado sem projeto; depois de interpretar o texto, e antes de executar, informa o escopo com que vai rodar. Uma ação global (reindex, cota, busca no código) fica sem projeto mesmo com `project_slug`, um comando que não chega a executar também, e uma falha ao gravar o escopo impede a execução.
- O registro aparece em `project_status` (`operatorActions`) e em `list_operator_actions`, uma tool só de operador que lista as últimas 50 de um projeto ou de todos, inclusive as chamadas sem projeto (skills, locks, `command` sem projeto). No `review_task`, o comentário de veredito do PR ganha a linha `Registrado pelo operador em nome de <família>: <motivo>`, com o motivo em code span, abaixo da primeira linha que o release gate lê. Sem `on_behalf`, essa mesma posição diz `Registrado por <família> com a credencial de agente.`. A autoria vem logo após a primeira linha, antes de qualquer texto livre: o título da tarefa vai numa linha só, em code span, e o feedback do revisor vem citado (`> `), com toda quebra de linha normalizada, para não se passar pela nota do operador. Se o comentário falhar, o erro traz o comentário inteiro para o operador publicar.
- Tokens de agente (`MCP_AGENT_TOKENS`) não podem usar `on_behalf`. Eles continuam agindo só como a própria família.

### 6.2 Token próprio para o Claude Code

Sem token próprio, todo `claim_task` e `complete_task` do Claude Code precisaria de `on_behalf`. O trabalho normal dele passaria a ser registrado como exceção. Por isso, o Claude Code usa uma credencial da família `claude`. O operador faz estes passos. Nenhum agente lê ou grava tokens.

1. Gere um token aleatório com pelo menos 32 caracteres, diferente de `MCP_AUTH_TOKEN`, de `MCP_READ_ONLY_TOKEN` e dos outros tokens de agente.
2. Acrescente a entrada `"claude": "<token>"` ao JSON de `MCP_AGENT_TOKENS`, preservando as famílias que já existem. Grave com `wrangler secret put MCP_AGENT_TOKENS` no Worker raiz, colando o JSON no prompt. Não passe o valor por pipe.
   - Um JSON inválido, um token curto ou um token repetido faz **toda** autenticação por bearer responder 500 `auth_not_configured`, inclusive a do operador (seção 1). Se isso acontecer, siga o passo 1 da seção 2.
3. Na configuração MCP do Claude Code, troque o header `Authorization` do servidor `devflow-cloud` para `Bearer <token claude>`.
4. Confira com `connection_identity`. A resposta deve ser `{"mode": "agent", "agent": "claude"}`.
5. Para as tools de operador (`update_task`, `set_agent_tier`, `rebalance_tasks` e outras), que um token de agente não chama, use o token de operador **fora da sessão de trabalho do agente**: num perfil ou numa sessão administrativa separada, que você mesmo conduz.
   - Não deixe os dois servidores ativos na mesma sessão. Com o token de operador disponível, o agente poderia chamar as tools privilegiadas por ele, e a separação por família perderia o efeito.
   - No Claude Code, por exemplo, configure o servidor de operador num escopo que a sessão do agente não carrega (outro projeto ou outro perfil de usuário) e abra essa sessão só para administrar e para exceções com `on_behalf`.

Com o token de agente, o Claude Code passa a seguir as mesmas regras do codex:
- só grava Git na branch da tarefa que detém (`claude/<projeto>-<seq>`);
- `complete_task` exige lease válido.

### 6.3 Ordem segura de implantação

O merge em `main` dispara o deploy, e o PR com `devflow-review: APPROVED` é mesclado sozinho quando o CI fica verde. Por isso, conclua a seção 6.2 **antes** de aprovar o PR que ativa a recusa. Na ordem inversa, o Claude Code perde `claim_task` e `complete_task` até receber o token próprio.

Para reverter, reverta o PR. A tabela `operator_actions` pode ficar no banco: a migração é aditiva e nada mais depende dela.
