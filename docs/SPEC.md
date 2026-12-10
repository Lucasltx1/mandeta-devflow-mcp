# SPEC — Extensão MCP (Roteador Automático de Agentes)

## Objetivo
Construir um roteador automático de tarefas integrado ao ecossistema MCP (`devflow-cloud`) rodando na nuvem da Cloudflare (Workers + D1 + KV), capaz de distribuir tarefas entre agentes principais (`claude`, `codex`, `antigravity`) e agentes/modelos externos (ex.: GitHub Copilot), considerando especialidade, complexidade, custo/limite de cota e garantindo revisão cruzada obrigatória por outra família.

## Usuários
- **Orquestrador / Desenvolvedor:** Cadastra agentes, acompanha cotas, visualiza fila de tarefas e revisões em um painel leve.
- **Agentes (Workers/CLI/MCP):** Consultam próximas tarefas atribuídas, reportam consumo de cota e submetem PRs para revisão.

## Requisitos funcionais
1. **Registro de agentes e capacidades:** Cadastrar agentes com `id`, `family` (`claude`, `codex`, `antigravity`, `copilot`, etc.), `specialties` (ex.: `ui`, `crud`, `security`, `tests`, `docs`), `max_weight` (`light`, `heavy`) e `daily_quota`.
2. **Motor de roteamento automático:** Ao receber uma tarefa, calcular o melhor agente disponível com base em:
   - Match de especialidade (`kind` / tags da tarefa).
   - Complexidade (`light` vs `heavy`).
   - Cota disponível (priorizar agentes ociosos ou com menor uso relativo no período).
3. **Revisão cruzada obrigatória:** Para tarefas `light` e `heavy`, só agentes com `max_weight = 'heavy'` de **outra família** podem ser sugeridos ou atribuídos como revisores.
4. **Integração GitHub + Cloudflare:** Receber webhooks de PR/push do GitHub para atualizar status de tarefas e disparar atribuição de revisão.
5. **Painel de status (UI):** Tela web estática simples para visualizar agentes ativos, cotas consumidas, fila de tarefas e histórico de roteamento.

## Requisitos não funcionais
- Baixa latência na borda (Cloudflare Workers).
- Persistência transacional em Cloudflare D1 e cache de cotas em Cloudflare KV.
- Segurança: validação de assinatura HMAC nos webhooks do GitHub e autenticação por Bearer token nos endpoints administrativos.

## Arquitetura
- **Cloudflare Worker (TypeScript):** API REST, motor de roteamento, adaptador para agentes externos (ex.: GitHub Copilot) e receptor de webhooks do GitHub.
- **Adaptador para agentes externos (decisao do operador, 2026-12-09):** webhook assinado generico. Um agente com `dispatch_url` recebe por POST a tarefa atribuida a ele (como implementador ou revisor), assinada com HMAC-SHA256 no header `X-Extensao-Signature-256` usando o segredo `DISPATCH_SECRET`. As entregas ficam numa fila de saida no D1 (`dispatches`), gravada na mesma transacao da atribuicao, com retentativa por Cron e limite de tentativas.
- **Integracao com o `devflow-cloud` (decisao do operador, 2026-12-09):** o `devflow-cloud` (Worker principal do repositorio mandeta-devflow-mcp) consulta este roteador por Service Binding (`POST /route` com `dry_run: true`, decisao do operador de 2026-12-09) para sugerir implementador e revisor, sem gravar tarefa nem debitar cota aqui. O `devflow-cloud` continua a fonte da verdade das tarefas; sem o binding configurado, ele mantem o comportamento atual.
- **Cloudflare D1 (SQLite):** Armazenamento de `agents`, `tasks`, `routing_logs`, `quotas` (historico diario de consumo), `task_reviews` e `dispatches`.
- **Cloudflare KV:** Cache rápido de estado/disponibilidade e contadores de rate-limit.
- **Frontend estático (HTML/CSS/JS):** Painel de monitoramento servido via Cloudflare Pages ou Assets do Worker.

## Modelo de dados (D1)
- `agents`: `id` (TEXT PK), `name` (TEXT), `family` (TEXT), `specialties` (TEXT JSON), `max_weight` (TEXT), `daily_quota` (INTEGER), `used_quota` (INTEGER), `active` (INTEGER).
- `tasks`: `id` (TEXT PK), `title` (TEXT), `kind` (TEXT), `weight` (TEXT), `status` (TEXT), `assignee_id` (TEXT), `reviewer_id` (TEXT), `pr_url` (TEXT), `created_at` (TEXT).
- `routing_logs`: `id` (TEXT PK), `task_id` (TEXT), `selected_agent_id` (TEXT), `reason` (TEXT), `score` (REAL), `created_at` (TEXT).
- `agents` tambem guarda `quota_period` (TEXT, data UTC do consumo em `used_quota`) e `dispatch_url` (TEXT, opcional, somente `https`).
- `quotas`: `agent_id` (TEXT), `period` (TEXT, data UTC), `used` (INTEGER), `daily_limit` (INTEGER); chave (`agent_id`, `period`). Historico de consumo, atualizado na mesma transacao de cada debito ou devolucao; a cota viva continua em `agents`.
- `task_reviews`: veredito de cada revisao (`task_id`, `reviewer_id`, `verdict`, `note`, `created_at`).
- `dispatches`: fila de saida do adaptador (`id`, `agent_id`, `task_id`, `role`, `status`, `attempts`, `next_attempt_at`, `last_error`, `created_at`).

## Endpoints
- `GET /health` — Status do Worker e D1.
- `GET /agents` e `POST /agents` — Listar e cadastrar/atualizar agentes e cotas.
- `POST /route` — Recebe metadados da tarefa e retorna o agente e revisor escolhidos, registrando em `routing_logs`. Com `dry_run: true` (sem `task_id` nem `pr_url`) responde 200 com a mesma sugestao e nao grava nada: nem tarefa, nem `routing_logs`, nem cota, nem entrega.
- `POST /tasks/:id/complete` — Marca implementação como concluída e aciona atribuição do revisor de outra família.
- `POST /webhooks/github` — Recebe eventos de PR do GitHub (com validação HMAC).
- `POST /tasks/:id/review` — Veredito do revisor (`approved` leva a `done`; `changes_requested` devolve ao implementador).
- `GET /dashboard/data` — Dados agregados para o painel web, incluindo `quota_history` (consumo dos ultimos 7 dias por agente).

O roteamento aceita um `pr_url` opcional para vincular a tarefa a um PR do GitHub. A conclusão administrativa também aceita esse campo quando a tarefa entra na fila ou em revisão. Concluir uma implementação coloca a tarefa em `in_review` quando há um revisor elegível ou em `review_pending` quando é preciso aguardar cota ou outra família. Repetir a solicitação permite tentar novamente uma revisão pendente.

O webhook usa o segredo `GITHUB_WEBHOOK_SECRET` para validar `X-Hub-Signature-256` sobre o corpo original. Eventos `opened`, `reopened`, `synchronize` e `ready_for_review` de PRs fora de rascunho avançam a tarefa quando a URL está vinculada a uma única tarefa. A entrega de `push` é reconhecida sem transição, pois não identifica um PR vinculado.

O resumo do painel exige o Bearer administrativo e retorna `agents`, `task_counts`, `tasks` e `routing_logs`. A fila inclui até 50 tarefas abertas e o histórico contém até 50 registros recentes.

## Interface
- **Painel de Roteamento (única página com 3 seções):**
  1. **Cards de Agentes:** Nome, família, especialidades, barra de progresso da cota diária e badge de status (`disponível`, `ocupado`, `esgotado`).
  2. **Fila de Tarefas e Revisões:** Tabela com tarefa, peso (`light`/`heavy`), implementador, revisor e status.
  3. **Log de Decisões:** Lista das últimas atribuições mostrando o motivo/score do roteamento.
- **Estados:** Loading skeleton, estado vazio ("Nenhuma tarefa na fila") e alerta visual quando um agente atingir >= 90% da cota.

## Stack e comandos
- **Stack:** TypeScript, Cloudflare Workers (`wrangler`), Cloudflare D1, Cloudflare KV, HTML/CSS/JS vanilla.
- **Execução local:** `npx wrangler dev`
- **Testes:** `npm test` (Vitest)
- **Deploy:** `npx wrangler deploy`
- **Convenções:** Sem secrets no código; usar `wrangler secret put` para tokens e chaves HMAC.

## Fora de escopo
- Machine learning para predição de tempo de tarefa.
- Suporte a GitLab/Bitbucket no MVP (apenas GitHub).
- Execução direta de LLMs dentro do Worker (o Worker apenas roteia e adapta).

## Riscos
- **Cota dessincronizada:** Mitigado com reset diário e atualização via KV + D1.
- **Falta de revisor disponível:** Se nenhuma outra família tiver um agente ativo com `max_weight = 'heavy'` e cota disponível, a sugestão fica em fila e a tarefa entra em `review_pending` ao concluir a implementação.
