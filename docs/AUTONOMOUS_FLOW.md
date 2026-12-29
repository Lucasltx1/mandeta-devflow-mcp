# Fluxo Autônomo MCP (`automacao-mcp`)

Este documento descreve a arquitetura, a configuração do runner local no Windows, o mecanismo de fallback/cooldown de tokens e o formato de entrega final do ecossistema `devflow-cloud` (`mandeta-devflow-mcp` + `mcp-auto-sync`).

## 1. Visão Geral da Arquitetura

O fluxo elimina a necessidade de credencial de operador humana durante a execução:

1. **Orquestrador (`mandeta-devflow-mcp` — Cloudflare Worker):**
   - Gerencia a fila de tarefas, perfis de agentes (`agent_profiles`), `quotaStatus` e `cooldownUntil`.
   - Realiza o roteamento automático entre agentes elegíveis (`claude`, `codex`, `antigravity`, `copilot`, `hermes`, etc.).
   - Executa auto-merge na branch `main` após revisão cruzada positiva e dispara o deploy automático.
2. **Runner Local (`mcp-auto-sync` — Windows):**
   - Faz polling periódico no Worker para buscar tarefas prontas.
   - Invoca o CLI local do agente escalado e captura saída/erros de limite de tokens.
3. **Regras Globais:**
   - Templates sincronizados em `AGENTS.md`, `CLAUDE.md` e regras dos agentes integrados garantem que qualquer pedido de código utilize o MCP automaticamente.

## 2. Fallback e Cooldown Dinâmico de Tokens

- Quando um agente atinge o limite de tokens/quota, o runner (ou o próprio agente) aciona `POST /api/agents/:id/quota-exhausted` informando `cooldownUntil` (horário estimado de reset).
- O Worker marca o agente como `exhausted` e devolve a tarefa para a fila sem perder progresso, reatribuindo-a automaticamente a outro agente elegível disponível.
- Se **todos** os agentes elegíveis estiverem em cooldown, a tarefa aguarda na fila.
- O **Cron Trigger** (`wakeAgents` / `POST /api/cron/wake-agents`) verifica periodicamente os agentes com `cooldownUntil <= now`, restaura `quotaStatus = available` e reativa as tarefas pausadas automaticamente.

## 3. Configuração e Execução do Runner Local (Windows)

No diretório `mcp-auto-sync`:

1. Instale as dependências (caso ainda não tenha instalado):
   ```powershell
   npm install
   ```
2. Verifique a configuração do runner:
   ```powershell
   npm run runner:check
   ```
3. Inicie o runner autônomo:
   ```powershell
   npm run runner:start
   ```
4. Para sincronizar as regras globais de uso obrigatório do MCP nos agentes integrados (dry-run):
   ```powershell
   npm run sync:dry-run
   ```

> **Requisito:** mantenha a máquina Windows ligada com as sessões dos CLIs locais autenticadas para que o runner possa executá-los.

## 4. Auto-Merge, Deploy e Auto-Correção

- Após a revisão cruzada (`review_task`) aprovar o PR e o CI passar, o Worker realiza o **auto-merge** na `main` e dispara o deploy.
- O resultado do deploy é reportado em `POST /api/deploy/webhook`:
  - **Sucesso:** o projeto é finalizado e o resumo é entregue.
  - **Falha:** se `deployAttempt < 3`, o Worker cria automaticamente uma tarefa de correção que entra na fila normal respeitando disponibilidade de tokens e cooldowns. Acima de 3 tentativas, o fluxo pausa para evitar loop infinito de consumo.

## 5. Formato da Entrega Final

Ao concluir o projeto, o usuário recebe apenas o resultado consolidado:
- Link do(s) PR(s) mergeado(s) na `main`
- URL do deploy publicado
- Relatório final em `docs/REPORT.md`
