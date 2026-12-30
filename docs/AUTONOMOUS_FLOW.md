# Fluxo autônomo pelo MCP

Como uma tarefa sai da fila, é implementada por um agente, passa por revisão e chega à produção, e como rodar o executor local no Windows. Contratos e regras completas: [SPEC.md](SPEC.md).

## 1. Arquitetura

| Parte | O que faz |
|---|---|
| **devflow-cloud** (Cloudflare Worker) | Guarda projetos, tarefas e perfis dos agentes; escolhe quem recebe cada tarefa; controla reservas, cota e vereditos. |
| **Executor local** (`mcp-auto-sync/src/runner.ts`) | Consulta a fila, reivindica a tarefa, roda o CLI do agente e avisa quando a cota acaba. |
| **GitHub Actions** | Roda o CI, faz o merge do PR aprovado e publica em produção. |
| **Regras globais** (`mcp-auto-sync/templates/`) | Mandam o agente consultar o MCP em todo pedido de código. Há modelos para Antigravity, Claude Code e Codex; Copilot e Hermes ainda não têm. |

Caminho de uma tarefa:

1. `create_project` cria o projeto e as tarefas.
2. Um agente reivindica a tarefa, trabalha em `<familia>/<projeto>-<numero>`, abre o PR em draft e entrega com `REVIEW`.
3. Um agente de outra família, no nível `heavy`, revisa o commit e registra o veredito.
4. **O operador tira o PR do draft.** Com CI verde e aprovação do commit atual, o merge e o deploy são automáticos.

### O que ainda depende de uma pessoa

- Tirar o PR do draft: o executor nunca faz isso.
- Pedir a revisão a outro agente: o executor só implementa.
- Resolver tarefas `BLOCKED` e falhas de deploy depois da terceira correção.
- Manter o computador ligado, os CLIs autenticados e o executor rodando.

## 2. Cota e espera

Quando o CLI falha por limite de uso, o executor avisa o devflow-cloud (`report_quota_exhausted`). Outros clientes podem usar `POST /api/agents/:id/quota-exhausted`, com a mesma autenticação do `/mcp`.

- **Família em espera:** fica `exhausted` até o horário informado, no máximo 31 dias à frente. Até lá, não consegue reivindicar tarefas.
- **Tarefas em andamento:** todas as da família voltam à fila, em todos os projetos, inclusive as de uma sessão aberta por você.
- **Troca de agente:** a tarefa vai para outra família disponível que tenha a capacidade e o nível exigidos. Se não houver, espera.
- **Tarefa com PR vinculado:** continua com a família dona da branch e espera o retorno dela.
- **Trabalho parcial:** o próximo agente recebe o último `checkpoint` enviado e o que estiver na branch. O que não foi salvo em um deles se perde.
- **Horário de retorno:** vem da mensagem do CLI. Sem horário, o executor usa 1 hora para limite de uso e 15 minutos para limite de taxa. Cota mensal sem data volta no dia 1º, em UTC.
- **Privacidade:** o servidor guarda só a categoria do erro, nunca o texto do provedor.

A retomada é automática: um cron interno roda aos minutos 7, 17 e 37 de cada hora, libera as famílias com prazo vencido e tenta redistribuir o que estava esperando. Não há endpoint para acioná-lo. Um `exhausted` definido pelo operador sem horário de retorno não é liberado pelo cron.

Se um agente parar sem avisar, a reserva da tarefa vence, a família fica `throttled` e a tarefa volta à fila para outro agente compatível.

## 3. Executor local no Windows

### Requisitos

- Node.js 22.18 ou mais novo.
- CLI do agente instalado e autenticado. `claude`, `codex` e `copilot` funcionam direto; outros, como `hermes`, precisam de um adaptador ([contrato](../cloud-agents/EXECUTORS.md)).
- Uma credencial do devflow-cloud para cada família. A do operador é recusada.
- Família habilitada no servidor.

### Preparar

Na raiz do repositório, instale as dependências:

```powershell
npm ci
```

Entre na pasta do executor:

```powershell
cd mcp-auto-sync
```

Informe a credencial da família. O valor fica oculto e vale só para esta janela:

```powershell
$env:DEVFLOW_CLAUDE_TOKEN = [Net.NetworkCredential]::new('', (Read-Host 'Token' -AsSecureString)).Password
```

Para outra família, troque `CLAUDE` por `CODEX`, `COPILOT` etc. Nunca grave o token em arquivo versionado nem o escreva direto no comando.

Confira credencial, CLI e habilitação, sem executar nenhuma tarefa:

```powershell
npm run runner -- meu-projeto --check
```

A resposta esperada é uma linha com `"event":"ready"` por família.

**Só para o Codex:** o `~/.codex/config.toml` precisa ter o servidor `devflow-cloud` e aprovar `claim_task`, `heartbeat_task`, `create_branch`, `commit_files`, `open_pull_request` e `complete_task`. O [README do mcp-auto-sync](../mcp-auto-sync/README.md) mostra o formato. Sem isso, a primeira tarefa fica `BLOCKED` e o executor para. O `--check` não verifica essas aprovações.

### Rodar

Uma tarefa por família, no máximo:

```powershell
npm run runner -- meu-projeto --once
```

Contínuo, com todas as famílias configuradas:

```powershell
npm run runner -- meu-projeto
```

| Opção | Efeito |
|---|---|
| `--family NOME` | Usa só essa família. Pode ser repetida. |
| `--assigned` | Inclui tarefas já atribuídas à família. **Sem ela, só entram tarefas criadas sem responsável.** Não use se você trabalha nelas à mão. |
| `--once` | Consulta a fila uma vez, faz no máximo uma tarefa por família e termina. |
| `--check` | Confere a configuração e termina. |
| `--timeout-min N` | Limite de cada execução do CLI, de 1 a 240 minutos. O padrão é 30. |

| Variável | Uso |
|---|---|
| `DEVFLOW_<FAMILIA>_TOKEN` | Credencial da família. Obrigatória. |
| `DEVFLOW_<FAMILIA>_MODEL` | Modelo do CLI. Opcional; vale para `claude`, `codex` e `copilot`. |
| `DEVFLOW_<FAMILIA>_EXECUTOR` | Caminho absoluto do adaptador, para famílias sem CLI pronto. |

Para parar, use Ctrl+C: o executor termina a tarefa atual e sai. Um segundo Ctrl+C encerra o CLI, e a tarefa volta à fila quando a reserva vencer.

### O que esperar

- A fila é consultada a cada 20 segundos, e cada família faz uma tarefa por vez.
- O agente usa só as ferramentas do devflow-cloud, sem terminal nem arquivos locais. Os testes rodam no CI.
- Os agentes gravam apenas no repositório configurado no servidor.
- Depois de duas execuções sem entrega, a tarefa fica `BLOCKED`. A saída do CLI não é registrada: rode o CLI à mão para ver o motivo.
- Se uma família falhar, o motivo aparece na hora e as outras continuam.

`npm run runner:check` é outra coisa: roda os tipos e os testes do próprio executor, para quem altera o código.

## 4. Merge, deploy e correção

O merge é feito pelo workflow `auto-merge-reviewed.yml`, não pelo Worker. Ele exige, ao mesmo tempo:

- PR aberto, fora do draft, com base em `main` e branch no próprio repositório;
- CI verde no commit atual;
- veredito `APPROVED` desse mesmo commit. Um commit novo exige nova revisão.

Por isso, aprovar um PR que já está fora do draft e com CI verde **publica em produção**.

Depois do merge, `deploy.yml` roda o CI de novo, confere se todos os commits vieram de PR, aplica as migrações do banco e publica o Worker. A tag `deployed/production` marca o último commit publicado.

Se o deploy falhar, o GitHub avisa em `POST /webhooks/github` (evento *Workflow runs*, que precisa estar ativo no webhook do repositório). O devflow-cloud então:

1. abre um aviso ao operador;
2. cria uma tarefa de correção `heavy` no projeto que originou o commit, para a família que o implementou ou, se ela não puder assumir, para outra disponível;
3. mantém uma correção aberta por vez e no máximo três entre dois deploys com sucesso. Depois disso, fica só o aviso.

A correção segue o fluxo normal, com PR, revisão e saída do draft. Como já nasce com responsável, o executor local só a pega com `--assigned`. Se o commit não pertencer a uma tarefa, só o aviso é aberto. Um deploy com sucesso resolve o aviso e zera a contagem.

## 5. Entrega final

O servidor não marca o projeto como finalizado nem envia notificação. O projeto termina quando todas as tarefas estão `COMPLETE`, o que `project_status` mostra. O agente que faz a validação final entrega o resumo ao usuário neste formato:

```markdown
**Resultado:** o que mudou para quem usa, em uma ou duas frases.
**PRs:** links dos PRs mergeados em `main`.
**Deploy:** URL publicada e link da execução do deploy.
**Relatório:** docs/REPORT.md
**Verificado:** testes e conferências feitos, com o resultado.
**Pendente:** o que não foi verificado ou depende do usuário. Omitir se não houver.
```

O resumo nunca inclui tokens, senhas ou dados pessoais. PR aprovado mas não publicado deve aparecer em **Pendente**, não como entregue.
