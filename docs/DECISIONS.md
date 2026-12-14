# DECISIONS

## 2026-12-10 — PR sempre contra `main` (sem PR empilhado)
- **Decisão:** todo PR deste repositório tem base `main`. Trabalho que depende de outro PR ainda aberto espera o merge e sai de uma branch nova a partir de `main`, ou entra no mesmo PR.
- **Motivo:** o release gate (`scripts/release-gate-core.ts`, `evaluateRelease`) exige que cada commit desde `deployed/production` esteja associado a um PR mergeado em `main`, e o GitHub associa o commit só ao PR por onde ele entrou. O #73 foi aberto com base `feat/extensao-mcp-dispatch-adapter` (empilhado sobre o #72); o commit `392fe1e` ficou ligado só ao #73, e todo deploy a partir do merge do #72 foi bloqueado ("direct push: commit 392fe1e is not part of a PR merged into main"; issues #74 e #76).
- **Consequência:** a saída é o recovery auditado (decisão de 2026-12-04), que exige aprovação de IA publicada antes do merge no PR do head de `main`; este PR existe também para servir de head aprovado. Mudanças grandes com dependência entre PRs passam a ser sequenciais.

## 2026-12-08 — Consistência com eventos fora de ordem (v3, tarefa 7)
- **Decisão:** webhook, fila e skills reconciliam pelo estado atual (HEAD de `main`), não pelo commit do evento. Falha no índice candidato volta à fila. A escrita de vetores é precedida por uma intenção no D1. Push truncado dispara reconciliação pela árvore. O rebaixamento automático é um UPDATE condicionado a `tier`/`tier_set_at`. O comentário de aprovação de skill tem reenvio idempotente.
- **Motivo:** mensagens atrasadas sobrescreviam vetores novos e revogavam skills novas. Falhas no candidato e no D1 deixavam o índice desatualizado ou com vetores órfãos sem sinal. Um rebaixamento concorrente apagava uma promoção manual. Um comentário de aprovação perdido travava o gate sem caminho de volta.
- **Consequência:** cada caminho custa uma leitura de árvore do HEAD e um lease no D1 (na própria linha de controle, sem tabela nova). Entregas sobrepostas do mesmo caminho voltam à fila com atraso igual ao tempo restante do lease; um writer que morre sem expirar o lease bloqueia o caminho por até 20 min (o lease precisa durar mais que os 15 min de um consumidor, senão seria tomado de um writer vivo). Push truncado responde `502` se a reconciliação não puder ser enfileirada, se a árvore vier truncada ou se alguma skill não puder ser conferida; essa conferência roda antes da resposta e percorre todas as skills `ACTIVE` (cada uma custa algumas leituras de árvore: com muitas skills, o limite de subrequests do Worker vira falha visível, não silêncio). O reenvio de comentário de skill segue o veredito mais recente que o gate leria e, se um veto chegar durante o reenvio, apaga o comentário reenviado (exige permissão de apagar comentários de issue no token do Worker). Linhas `'pending'` antigas (código anterior ao lease) são tratadas como lease (revisão do codex no #60, rodada 2). Rodada 3 (#61): o veto editado num comentário já lido também retira o reenvio; o atraso do lease vale quando só o candidato está ocupado; uma remoção atrasada não revoga a mesma versão restaurada em `main`. Rodada 4 (#62): o veto editado é detectado também pelo corpo (o GitHub informa `updated_at` em segundos); a conferência de presença de cada skill passa a rodar sob um lock do `AgentCoordinatorDO` por nome, sem migração (holder de sistema, sem tarefa), e uma skill removida pelo sistema que volta a `main` com o mesmo conteúdo é restaurada, o que substitui a marcação de `updated_at` da rodada 3 (que alterava o `activatedAt`). Efeito: um lock de agente sobre `.devflow/` bloquearia a conferência (vira `failed`, visível). Rodada 5 (#63): a promoção de `APPROVED` também roda sob o lock; push truncado revisita as skills removidas pelo sistema; a restauração só vale se a remoção for a revogação mais recente. **Fica para tarefa separada:** em push normal, uma conferência que falha (lock ocupado por mais de 15 s, GitHub fora) só é logada, e o GitHub não reenvia entregas sozinho; a correção é levar a conferência de skills para a `INDEX_QUEUE`, com retry. Também fora deste escopo, no `AgentCoordinatorDO`: o alarme pode sobrescrever um agendamento mais cedo, e um lock gravado antes de `scheduleAlarm` falhar fica órfão até o TTL. **Risco aceito:** entre publicar o comentário reenviado e apagá-lo (milissegundos), um run do release gate que leia os comentários nesse intervalo, com merge já feito, ainda vê a aprovação como o veredito mais recente; fechar isso exigiria mudar o gate, e o veto continua visível no PR para o operador. Uma falha persistente no candidato atrasa o run em até `MAX_QUEUE_RETRIES` tentativas. O reenvio do comentário só cobre `APPROVED`: uma skill `REJECTED` nunca ativa, mesmo sem o comentário. Nenhuma mudança de chunker, embedding, metadados ou dimensões: o Vectorize não precisa de índice novo.

## 2026-12-07 — review_task aceita PR mergeado (revisão pós-merge)
- **Decisão (do operador, opção 1):** `review_task` aceita PR aberto ou mergeado; continua recusando PR fechado sem merge.
- **Motivo:** o operador mergeia antes do veredito (com `GATE_REQUIRE_REVIEW=false`), e as tarefas 3, 4, 5, 6 e 8 da v3 ficaram presas em `REVIEW`: o codex não conseguia gravar o veredito. Fechar por `update_task` deixaria o registro sem revisão cruzada.
- **Complemento (do operador, revisão do codex no #58):** o release gate ignora qualquer `devflow-review:` publicado ou editado depois do `merged_at` do PR. Sem isso, um `review_task` que lesse o PR ainda aberto e comentasse depois do merge publicaria o formato que o gate lê. Efeito colateral aceito: no recovery, uma aprovação do head publicada depois do merge não conta mais.
- **Consequência:** o veredito pós-merge fica preso ao head SHA do PR e é publicado nele como registro (`devflow-postmerge-review:`), que o release gate ignora (revisão do codex no #57): uma aprovação pós-merge não pode liberar no gate um PR que ninguém revisou antes do deploy, e um veto pós-merge não bloqueia publicações que incluam o PR. `CHANGES_REQUESTED` devolve a tarefa ao implementador, e a correção vai em PR novo, revisado aberto. O revisor deve considerar os follow-ups já mergeados ao julgar a tarefa.

## 2026-12-07 — query_memory com texto e tags ranqueia só as 49 mais recentes com as tags (v3, tarefa 8)
- **Decisão (do operador):** aceitar o limite. Com `query` e `tags`, o servidor filtra no D1 as memórias que têm todas as tags, pega as 49 mais recentes e as ordena por similaridade com a query (uma chamada de embedding: a query mais as 49).
- **Motivo:** o Vectorize não filtra por tag (as tags ficam numa string de metadados sem índice), e cortar no topK antes do filtro perdia memórias com a tag. As alternativas eram índice novo com as tags filtráveis (blue/green) ou comparar com todas as memórias da tag a cada consulta.
- **Consequência:** uma memória com a tag mais antiga que as 49 mais recentes não aparece nessa busca, mesmo sendo a mais relevante. Sem `query`, ou sem `tags`, nada muda. Para buscar além disso, refine as tags ou a categoria. Revisitar se alguma tag passar de 49 memórias por projeto.

## 2026-12-07 — Throttle com validade e lock vinculado à tarefa (v3, tarefa 5)
- **Decisão:** `throttled` expira após 30 min ou no próximo claim/heartbeat da família; o TTL do lease fica guardado no DO e o heartbeat sem TTL o reaproveita; `acquire_file_lock` exige a tarefa e que o agente a detenha, e o heartbeat renova esses locks.
- **Motivo:** a recuperação de lease marcava a família como `throttled` sem caminho de volta, o heartbeat sem TTL encurtava leases longos para 900 s, e locks sem tarefa nunca eram liberados com ela.
- **Consequência:** a posse é verificada na borda (tool/serviço), não no DO: chamadas internas ao coordenador ainda aceitam `taskId` nulo. Um `throttled` definido pelo operador também expira em 30 min; para bloquear de vez, use `exhausted`. Leases abertos antes do deploy não têm TTL guardado: o primeiro heartbeat sem `lease_ttl_sec` usa 900 s. A checagem de posse no DO roda sob `blockConcurrencyWhile`, então nenhuma outra chamada ao coordenador intercala entre a leitura do lease e a criação do lock.

## 2026-12-07 — Identidade do agente vinculada à credencial (v3, tarefa 1)
- **Decisão (do operador, aprovada na auditoria cruzada):** cada família de agente recebe um bearer próprio em `MCP_AGENT_TOKENS`. Com ele, o argumento `agent` deixa de ser autodeclarado: só vale a família do token (e seus subagentes), e as tools de operador ficam vedadas.
- **Motivo:** com um bearer único, qualquer agente podia aprovar a própria tarefa (`review_task(agent="codex")`), registrar duas aprovações de skill e se promover com `set_agent_tier`.
- **Consequência:** a proteção só vale para clientes migrados para o token da própria família; `MCP_AUTH_TOKEN` continua com poder total e deve ficar só com o operador. Reportar a própria cota pelo MCP passa a exigir o operador.

## 2026-12-04 — Recuperação auditada de deploy bloqueado
- **Decisão (do operador):** preservar o histórico e adicionar um workflow manual de recuperação, separado do deploy automático normal.
- **Autorização:** somente uma issue aberta criada pelo release gate, com comentário de `OWNER` começando `devflow-recovery: APPROVED <head-sha>` e motivo, pode autorizar o recovery. O SHA deve coincidir com o `GITHUB_SHA` do workflow e o head atual de `main`, cuja associação de commit precisa apontar para PR mergeado com aprovação de IA; quem dispara deve ser o mesmo autor do comentário; CI precisa passar. O workflow aplica as migrações e publica, e só então move `deployed/production`.
- **Consequência:** recovery não enfraquece nem contorna o gate do push normal; não usar deploy manual nem avançar a tag à mão.

## 2026-12-03 — Agentes heavy não são rebaixados automaticamente
- **Decisão (do operador, opção b):** abaixo do limite de rebaixamento, uma família heavy só é sinalizada (`belowDemotionThreshold` em `agent_stats` e log `stats.heavy_below_threshold`); light continua indo para probation sozinho.
- **Motivo:** só heavy revisa; rebaixar um heavy, com o outro sem cota, travaria todas as revisões.
- **Consequência:** a queda de um heavy é decisão do operador, com `set_agent_tier`.

## 2026-12-02 — Remover o painel web
- **Decisão (do operador):** o projeto passa a ser só o servidor MCP. Foram removidos o painel estático (`public/`, binding `ASSETS`), a API REST `/api/*` (incluindo `POST /api/command`) e o login do painel (GitHub OAuth, chave mestra e cookie de sessão).
- **Motivo:** o painel não servia ao fluxo desejado (fazer um pedido e ele seguir antigravity > codex > claude) e não permitia criar projetos; as IAs já usam Vectorize, D1, locks e GitHub direto pelo `/mcp`.
- **Mantido:** `/mcp` (Bearer `MCP_AUTH_TOKEN` ou Cloudflare Access), `/webhooks/github`, fila de indexação e Durable Object. A tool MCP `command` continua existindo.
- **Consequência:** os secrets `SESSION_SECRET`, `PANEL_MASTER_KEY` e `GITHUB_OAUTH_CLIENT_SECRET` foram apagados do Worker em 2026-12-02; o OAuth App do GitHub deixa de ser usado e deve ser excluído manualmente no GitHub.

## 2026-12-03 — Camadas de revisão, deploy automático e Vectorize blue/green
- **Decisão original (atualizada em 2026-12-14):** toda mudança no servidor passa por CI (`tsc` + testes) no PR e revisão por outra IA registrada como comentário `devflow-review: APPROVED|CHANGES_REQUESTED`; o merge e o deploy na Cloudflare são automáticos (GitHub Actions).
- **Proteção do `main`:** sem branch protection (repo privado no plano Free). Fica por convenção + alerta: o workflow de deploy só publica se o commit vier de PR mergeado com aprovação de IA posterior ao último commit; caso contrário não publica e abre uma issue.
- **Banco vetorial:** mudanças que afetam o Vectorize (chunker, modelo de embedding, metadados, dimensões) usam blue/green: índice novo versionado, reindex completo, avaliação com consultas-ouro e troca do binding via PR revisado; o índice anterior fica para rollback.
- **Limites conhecidos:** (1) todos os agentes usam a mesma conta GitHub, então o gate não prova *quem* revisou; a separação implementador ≠ revisor é garantida no servidor MCP (tarefa 14), não no GitHub. (2) O gate e o `deploy.yml` executados são os do próprio commit enviado: quem faz push direto pode alterá-los no mesmo push; é controle por convenção, não bloqueio. (3) Merge por *rebase* pode ser bloqueado se o GitHub não associar os commits reescritos ao PR (falha fechada); prefira merge ou squash.
- **Revisão da tarefa 13 (2026-12-03):** veredito amarrado ao SHA do head do PR (data de commit é controlada por quem faz push), gate cobre todo o intervalo desde o último deploy, filtra PRs pela base `main` e só aceita autores OWNER/MEMBER/COLLABORATOR.
- **Exceção pontual (operador, 2026-12-03):** nas tarefas 13–15 o Claude implementa e revisa (revisor em contexto separado); não vale como regra para as próximas.

## 2026-12-14 — Execução do pedido sem confirmações intermediárias
- Perfis extras já cadastrados são habilitados para roteamento, mas permanecem em `probation`; somente tarefas light podem ser atribuídas até promoção pelas métricas existentes. `create_project` distribui tarefas sem agente entre perfis elegíveis.
- O prompt MCP `executar-pedido` orienta o cliente a converter um pedido único em projeto/tarefas e conduzir implementação, revisão de outra família e CI. Ele não inventa execução de runner indisponível nem substitui a revisão automatizada.
- O workflow `auto-merge-reviewed.yml` mescla PRs abertos para `main` quando o comentário confiável mais recente aprova o SHA exato e a CI do SHA terminou com sucesso. Não faz checkout do PR. O deploy continua condicionado ao release gate.
- Agentes usam a mesma identidade GitHub; a associação do autor e o texto do veredito não provam criptograficamente qual família revisou. O servidor DevFlow valida a separação de famílias no momento de `review_task`/`review_skill`; o workflow de merge reutiliza o contrato do release gate.

## 2026-12-03 — v2: camadas de agentes, handoff reativo e skills propostas por agentes
- **Decisões (do operador):** nova versão do mesmo repositório. Agentes `heavy` (claude, codex) ficam com tarefas pesadas e revisão; agentes leves e novos com tarefas simples, sempre revisados. A pesquisa de novos agentes não se limita a DeepSeek e Grok: cobre outras ferramentas que contribuam para o fluxo (tarefa 16). Handoff só reativo, no lease expirado. Estado em D1 e skills na pasta `skills/` do repositório.
- **Governança das skills (operador escolheu a proposta do Claude):** qualquer agente derruba uma skill na hora; ativar exige o quórum de aprovações de famílias distintas e CI verde antes do merge automático.
- **Motivo atualizado:** agentes não podem aprovar a própria mudança; quórum de famílias distintas e CI verde são os controles independentes antes do merge automático.
- **Consequência:** o handoff reativo depende de checkpoints incrementais; agente sem checkpoint passa a tarefa só com o último commit.

## 2026-12-03 — Tarefa 16: agentes candidatos a clientes do `/mcp`
Critério eliminatório: conectar a MCP remoto Streamable HTTP com cabeçalho `Authorization: Bearer` fixo, confirmado em fonte primária. Todas as consultas foram feitas em 2026-12-03. Nenhum cliente foi testado contra o `/mcp` de produção; o primeiro uso de cada um vale como teste. A família de cada agente (para a revisão cruzada) é o `agent_id`.

| Cliente | `agent_id` | Conclusão | Motivo | Fonte primária |
|---|---|---|---|---|
| Grok Build | `grok` | entra como `probation` | `--transport http --header` e expansão de `${VAR}` em `headers`; preço não consta na doc lida (fontes secundárias citam assinatura SuperGrok) | [docs.grok.com](https://docs.grok.com/build/features/mcp-servers) |
| DeepSeek Harness + `@deepseek-ai/dsh-mcp-client` | `deepseek` | entra como `probation` | `transport: streamable-http` com `headers`, token por `process.env`. Risco: *developer preview* com mudanças incompatíveis anunciadas (MIT) | [README do plugin](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/mcp/mcp-client/README.zh.md), [repositório](https://github.com/deepseek-ai/deepseek-harness) |
| Qwen Code | `qwen` | entra como `probation` | `httpUrl` + `headers` e `qwen mcp add --header`. Risco: variável de ambiente em `headers` não documentada, então o token fica no arquivo de config do usuário | [docs Qwen Code](https://qwenlm.github.io/qwen-code-docs/en/users/features/mcp/) |
| Kimi Code CLI | `kimi` | entra como `probation` | `url` + `bearerTokenEnvVar`; credencial rejeitada fica `failed` sem retry. O antigo `kimi-cli` foi arquivado | [docs Kimi Code](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/mcp), [kimi-cli arquivado](https://github.com/MoonshotAI/kimi-cli) |
| Gemini CLI | — | não entra | No tier gratuito foi substituído pelo Antigravity CLI em 2026-06-18, e o Antigravity já é agente; sem variável de ambiente documentada em `headers` | [geminicli.com](https://geminicli.com/docs/tools/mcp-server/) |
| OpenCode | — | não entra como agente próprio | Suporta (`type: remote`, `headers`, `{env:NAME}`, `oauth: false`), mas é harness multimodelo: a família depende do modelo. Pode ser usado como cliente de um agente aprovado, com o `agent_id` do modelo | [opencode.ai](https://opencode.ai/docs/mcp-servers.md) |
| Cline | — | não entra como agente próprio | Suporta (`type: streamableHttp`, `headers`, `cline mcp add --header`); multimodelo, mesmo caso do OpenCode | [docs.cline.bot](https://docs.cline.bot/mcp/connecting-to-a-remote-server.md) |
| Goose | — | bloqueado | Página oficial consultada retornou 404; suporte só confirmado por fontes secundárias | — |
| Pi | — | bloqueado | Sem fonte primária encontrada | — |
| Aider | — | bloqueado | Sem cliente MCP nativo confirmado em fonte primária | — |

- **Sinal de limite:** nenhuma das docs lidas descreve um sinal padronizado de "limite de tokens atingido" que o cliente envie ao servidor. Isso confirma o desenho da tarefa 18: o gatilho é o lease expirado no servidor, não um aviso do cliente.
- **Até a tarefa 17:** os `agent_id` acima ainda não têm nível no servidor. Não atribuir tarefas a eles antes de `tier` existir.

## 2026-12-03 — Exceção: autorrevisão das tarefas 18 a 21 (codex sem cota)
- **Decisão (do operador, opção 2):** a exceção das tarefas 16 e 17 se estende às tarefas 18 (PR #8), 19 (PR #9), 20 e 21. O Claude implementa e revisa com um revisor em contexto separado, e os vereditos no PR dizem `by claude (self-review, exceção 2026-12-03)`.
- **Motivo:** o codex continua sem cota e as tarefas 20 e 21 dependem da aprovação da 18 e da 19.
- **Consequência:** a camada 2 vira autorrevisão nas tarefas 18 a 21; restam como controles independentes o CI e o merge do operador. Depois da tarefa 21, a exceção acaba.

## 2026-12-03 — Exceção: autorrevisão das tarefas 16 e 17 (codex sem cota)
- **Decisão (do operador):** com o codex sem cota, o Claude revisa as tarefas 16 (PR #5) e 17 (PR #7), que ele mesmo implementou. A revisão é feita por um revisor em contexto separado, e os vereditos no PR dizem `by claude (self-review, exceção 2026-12-03)`.
- **Motivo:** o PR #5 foi mergeado sem aprovação, o release gate bloqueou o deploy (issue #6) e as tarefas 18 a 21 dependem da 17.
- **Consequência:** a camada 2 vira autorrevisão nessas duas tarefas; restam como controles independentes o CI e o merge do operador. A exceção não vale para as tarefas 18 a 21: cada nova exceção precisa de decisão do operador.

## 2026-12-03 — Exceção: Claude implementa e revisa as tarefas 13 a 15
- **Decisão (do operador):** só desta vez, nada vai para o Codex; o Claude implementa e revisa as tarefas 13, 14 e 15. Depois da 15, os revisores voltam a ser outra IA.
- **Consequência:** a camada 2 vira autorrevisão nessas tarefas; restam como controles independentes o CI e o merge do operador. Os vereditos no PR dizem `by claude (self-review, exceção 2026-12-03)`.
