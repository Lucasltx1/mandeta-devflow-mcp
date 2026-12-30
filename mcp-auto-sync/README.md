# mcp-auto-sync

CLI em Python e API FastAPI na nuvem para sincronizar regras de uso automático do MCP `devflow-cloud` entre **Antigravity**, **Claude Code** e **Codex** em múltiplos desktops.

## Comandos da CLI

```bash
# Configurar URL da API na nuvem (o token é solicitado em prompt oculto ou via MCP_AUTO_SYNC_TOKEN)
mcp-auto-sync login --url https://sua-api.example.com

# Baixar templates da nuvem para cache local sem alterar arquivos dos agentes
mcp-auto-sync pull --profile default

# Baixar templates da nuvem e aplicar nos arquivos locais (com backup .bak)
mcp-auto-sync sync --profile default

# Enviar template atualizado para a nuvem
mcp-auto-sync push --agent antigravity --file templates/antigravity.md

# Verificar conectividade, token e blocos sincronizados nos 3 agentes
mcp-auto-sync doctor
```

## Executor local (`src/runner.ts`)

Consulta o devflow-cloud a cada 20 segundos, reivindica a tarefa da família, roda o CLI dela e confere a entrega. Também revisa as entregas das outras famílias. Precisa de Node 22.18 ou mais novo e de `npm ci` na raiz do repositório.

```bash
cd mcp-auto-sync
npm run runner -- meu-projeto --check             # confere credencial, CLI e habilitação, sem executar nada
npm run runner -- meu-projeto --once              # no máximo uma tarefa por família
npm run runner -- meu-projeto --family claude     # contínuo; sem --family, usa todas as configuradas
npm run runner -- meu-projeto --assigned          # inclui tarefas com assignee definido
npm run runner                                    # só revisões, em todos os projetos
npm run runner:check                              # tipos e testes
```

- **Credencial:** `DEVFLOW_<FAMILIA>_TOKEN`, uma por família. Cada CLI recebe só a da própria família.
- **CLIs prontos:** `claude`, `codex` e `copilot`. As demais, como `hermes`, usam um adaptador confiável com caminho absoluto em `DEVFLOW_<FAMILIA>_EXECUTOR` (contrato em `cloud-agents/EXECUTORS.md`).
- **Opcionais:** `DEVFLOW_<FAMILIA>_MODEL` escolhe o modelo; `--timeout-min` limita cada execução (padrão 30, máximo 240).
- **Quais tarefas:** por padrão, só as criadas sem `assignee`, distribuídas entre executores ativos. `--assigned` também executa as atribuídas à família; não use se você trabalha nelas à mão.
- **Revisões:** Claude e Codex revisam PRs em draft de outras famílias antes de pegar tarefas. O agente só lê e dá o parecer; o executor grava o veredito com a credencial da família. Limites e casos não cobertos em `docs/AUTONOMOUS_FLOW.md`.
- **Cota:** quando o CLI falha por limite, o executor avisa o MCP com o horário de retorno, a tarefa vai para outra família e esta espera o prazo. Sem horário na mensagem, espera 1 hora (limite de uso) ou 15 minutos (limite de taxa). Cota mensal volta no dia 1º, em UTC. O aviso devolve à fila todas as tarefas em andamento da família, em todos os projetos, inclusive as de uma sessão aberta por você ou de outro executor.
- **Falhas:** depois de duas execuções sem entrega, a tarefa fica `BLOCKED`. A saída do CLI não é registrada nem enviada.
- **Reserva:** é renovada a cada 2 minutos enquanto o CLI trabalha. Se a tarefa mudar de dono ou a reserva vencer (computador suspenso, por exemplo), o CLI é encerrado.
- **Sem conexão:** as chamadas são repetidas. No modo contínuo, o aviso de cota é repetido até o servidor aceitar. Com `--once`, recusa por configuração ou falha persistente termina com código 1.
- **Várias famílias:** são independentes. A que falhar aparece na hora e sai; as outras continuam, e o código final é 1. Família não habilitada ou projeto inexistente encerra a família.
- **Parar:** Ctrl+C termina a tarefa atual e sai; de novo, encerra o CLI, e a tarefa volta à fila quando a reserva vencer.

Os agentes trabalham só pelas ferramentas do devflow-cloud, sem terminal nem arquivos locais, e abrem o PR em draft. Os testes do projeto rodam no CI. O executor não tira PR do draft, não faz merge e não publica.

O Codex usa as aprovações do seu `~/.codex/config.toml`, que o executor não altera. Sem estas, ele bloqueia a primeira tarefa e para:

```toml
[mcp_servers.devflow-cloud.tools.create_branch]
approval_mode = "approve"

[mcp_servers.devflow-cloud.tools.commit_files]
approval_mode = "approve"
```

As ferramentas `claim_task`, `heartbeat_task`, `open_pull_request` e `complete_task` precisam da mesma aprovação. Os outros servidores MCP do Codex são desligados só nessas execuções; se algum continuar ativo, o executor não roda.

## Segurança
- As edições locais ocorrem apenas dentro dos marcadores `<!-- devflow-auto:start -->` e `<!-- devflow-auto:end -->`.
- Um backup `.bak` é criado antes de qualquer modificação.
