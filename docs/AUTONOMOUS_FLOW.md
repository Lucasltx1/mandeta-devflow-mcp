# Fluxo autônomo pelo MCP

Como uma tarefa sai da fila, é implementada por um agente, passa por revisão e chega à produção, e como rodar o executor local no Windows. Contratos e regras completas: [SPEC.md](SPEC.md).

## 1. Arquitetura

| Parte | O que faz |
|---|---|
| **devflow-cloud** (Cloudflare Worker) | Guarda projetos, tarefas e perfis dos agentes; escolhe quem recebe cada tarefa; controla reservas, cota e vereditos. |
| **Executor local** (`mcp-auto-sync/src/runner.ts`) | Consulta a fila, reivindica a tarefa, roda o CLI do agente e avisa quando a cota acaba. Também revisa o que as outras famílias entregaram. |
| **GitHub Actions** | Roda o CI, faz o merge do PR aprovado e publica em produção. |
| **Regras globais** (`mcp-auto-sync/templates/`) | Mandam o agente consultar o MCP em todo pedido de código. Há modelos para Antigravity, Claude Code e Codex; Copilot e Hermes ainda não têm. |

Caminho de uma tarefa:

1. `create_project` cria o projeto e as tarefas.
2. Um agente reivindica a tarefa, trabalha em `<familia>/<projeto>-<numero>`, abre o PR em draft e entrega com `REVIEW`.
3. Um agente de outra família, no nível `heavy`, revisa o commit e registra o veredito. O executor local faz isso sozinho.
4. **O operador tira o PR do draft.** Com CI verde e aprovação do commit atual, o merge e o deploy são automáticos.

### O que ainda depende de uma pessoa

- Tirar o PR do draft: o executor nunca faz isso.
- Pedir a revisão nos casos que o executor não cobre (veja [Revisão automática](#revisão-automática)).
- Resolver tarefas `BLOCKED` e falhas de deploy depois da terceira correção.
- Liberar a tarefa devolvida três vezes na revisão: depois da terceira devolução ela fica `BLOCKED`, e o operador a libera com `update_task(reset=true)`, que zera a contagem.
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

A retomada é automática: o cron de manutenção (`7,17,37 * * * *`) libera as famílias com prazo vencido e tenta redistribuir o que estava esperando. O outro cron do Worker (`*/30`) cuida do super-ai e não mexe em cota. Não há endpoint para acioná-lo. Um `exhausted` definido pelo operador sem horário de retorno não é liberado pelo cron.

Se um agente parar sem avisar, a reserva da tarefa vence e o servidor:

- devolve a tarefa à fila e marca a família como `throttled`;
- registra uma passagem com o último `checkpoint` ou, se não houver, com o aviso para recomeçar do último commit;
- entrega a tarefa a outra família compatível, se houver. Exceção: tarefa criada sem responsável que já tem PR fica com a família dona da branch.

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

**Só para o Codex:** o `~/.codex/config.toml` precisa ter o servidor `devflow-cloud` e aprovar `claim_task`, `heartbeat_task`, `create_branch`, `commit_files`, `open_pull_request` e `complete_task`; aprove também `acquire_file_lock` e `release_file_lock`, que o agente pode usar. As ferramentas de leitura não precisam de aprovação. O [README do mcp-auto-sync](../mcp-auto-sync/README.md) mostra o formato. Sem isso, a primeira tarefa fica `BLOCKED` e o executor para. O `--check` não verifica essas aprovações.

### Rodar

Uma tarefa por família, no máximo:

```powershell
npm run runner -- meu-projeto --once
```

Contínuo, com todas as famílias configuradas:

```powershell
npm run runner -- meu-projeto
```

Só revisões, em todos os projetos:

```powershell
npm run runner
```

| Opção | Efeito |
|---|---|
| `--family NOME` | Usa só essa família. Pode ser repetida. |
| `--assigned` | Inclui também as tarefas prontas (pendentes e com dependências concluídas) atribuídas à família. **Sem ela, só entram as criadas sem responsável**, que o servidor distribui entre os executores ativos. Não use se você trabalha nelas à mão. |
| `--once` | Consulta a fila uma vez, faz no máximo uma tarefa ou revisão por família e termina. |
| `--check` | Confere a configuração e termina. |
| `--timeout-min N` | Limite de cada execução do CLI, de 1 a 240 minutos. O padrão é 30. |

| Variável | Uso |
|---|---|
| `DEVFLOW_<FAMILIA>_TOKEN` | Credencial da família. Obrigatória. |
| `DEVFLOW_<FAMILIA>_MODEL` | Modelo do CLI. Opcional; vale para `claude`, `codex` e `copilot`. |
| `DEVFLOW_<FAMILIA>_EXECUTOR` | Caminho absoluto de um adaptador executável, para famílias sem CLI pronto. Ele recebe o projeto e o número da tarefa como argumentos. |

Para parar, use Ctrl+C: o executor termina a tarefa atual e sai. Um segundo Ctrl+C encerra o CLI, e a tarefa volta à fila quando a reserva vencer.

### Revisão automática

Antes de pegar uma tarefa, cada família procura entregas de outras famílias para revisar. Com projeto, só nele; sem projeto, em todos, uma vez por minuto. Deixe um executor sem projeto ligado para não precisar pedir revisão. Ele precisa da credencial das duas famílias, Claude e Codex: nenhuma revisa o próprio trabalho.

O executor envia ao CLI os critérios, o relatório e o diff completo. O agente só pode ler: ele termina com um parecer, e o executor o grava com a credencial da mesma família, sempre na tarefa e no commit que mandou revisar. Assim, um texto malicioso no diff não consegue levar o veredito para outra tarefa. Logo antes de gravar, o executor confere se a tarefa não mudou, se o commit é o mesmo e se o PR continua em draft; se algo mudou, descarta o parecer. Se o veredito for de devolução, a tarefa volta para quem implementou, e o executor daquele projeto a retoma (com `--assigned`, se ela nasceu com responsável).

O pedido exige abrir todos os arquivos alterados e responder critério por critério, com arquivo e linha. Mesmo assim, um modelo pode aprovar sem ler. Quando o Codex aprova sem ter aberto nenhum arquivo antes, o registro mostra `shallow_review`: o veredito vale, então leia o PR antes de tirá-lo do draft. O CLI do Claude não mostra as chamadas que fez, e o aviso não existe para ele.

**Modelo para revisar com o Codex:** `gpt-6.2-sol`, por `DEVFLOW_CODEX_MODEL`. Em 30/12/2026, três modelos revisaram duas vezes a mesma versão do PR 289, que tinha defeitos conhecidos. `gpt-6.2-sol` e `gpt-6.3-astra` abriram mais de 20 arquivos e acharam os defeitos nas duas vezes. `gpt-6-luna` foi irregular: na comparação abriu no máximo um arquivo e não chegou a um veredito; em revisões reais do mesmo dia, leu cinco arquivos em uma e aprovou sem abrir nenhum em outra. É uma amostra pequena, de um só PR, e as condições dos testes variaram entre os modelos. A variável também vale para as tarefas; sem ela, o CLI usa o modelo da sua configuração.

**Limite conhecido:** o servidor também confere, ao gravar, a versão da tarefa e o draft. A versão é conferida na mesma operação que grava. Já o draft está no GitHub: se você tirar o PR do draft na fração de segundo entre essa conferência e o comentário, a aprovação ainda vale. Nas revisões pedidas por uma pessoa, o veredito fica preso ao commit; para prendê-lo também aos critérios, envie `expected_updated_at` em `review_task`.

**Ele não revisa, e alguém precisa pedir:**

- PR fora do draft. Aprovar um PR assim, com CI verde, publica em produção; essa decisão é de uma pessoa. Se você tirar o PR do draft enquanto a revisão roda, o parecer é descartado;
- diff acima de 300 KB;
- tarefa de site, que exige conferência em navegador;
- tarefa sem PR ou com PR em outro repositório;
- entrega em que o CLI terminou duas vezes sem veredito (`review_failed` no registro). Se o servidor recusar o veredito, o registro mostra `verdict_refused` com o código, e o parecer não é reenviado. Se a conexão ou o GitHub ficarem fora do ar por mais de uma hora, aparece `verdict_not_recorded`, e o executor segue para as outras entregas. Já `verdict_not_published` indica que o veredito foi gravado, mas o comentário não chegou ao PR; sem ele, o merge automático não acontece. A entrega só é tentada de novo depois de uma nova entrega ou se o executor for reiniciado.

Só Claude e Codex revisam, e só com o CLI padrão, sem adaptador. Não há reserva de revisão: dois executores da mesma família podem gastar cota com a mesma entrega, e só o primeiro veredito vale.

### O que esperar

- A fila é consultada a cada 20 segundos, e cada família faz uma tarefa por vez.
- Claude, Codex e Copilot usam só as ferramentas do devflow-cloud, sem terminal nem arquivos locais, e gravam apenas no repositório configurado no servidor. Os testes rodam no CI.
- **Adaptadores não têm esse isolamento:** rodam com as permissões do seu usuário. Use só os que você confia.
- O resultado de cada tarefa sai no registro: `delivered` quando ela vai para `REVIEW` ou `COMPLETE`, e `blocked` quando termina `BLOCKED`, pelo agente ou pelo executor. Com `--once`, `blocked` encerra com código 1; o motivo está no relatório da tarefa. Nas revisões, aparece `reviewed`, `lost` (a tarefa, o commit ou a situação do PR mudou durante a revisão, e nada foi gravado) ou `review_failed`, que com `--once` também encerra com código 1.
- Depois de duas execuções sem entrega, a tarefa fica `BLOCKED`. A saída do CLI não é registrada: rode o CLI à mão para ver o motivo.
- Se uma família falhar, o motivo aparece na hora e as outras continuam.

`npm run runner:check` é outra coisa: roda os tipos e os testes do próprio executor, para quem altera o código.

## 4. Merge, deploy e correção

O merge é feito pelo workflow `auto-merge-reviewed.yml`, não pelo Worker. Ele exige, ao mesmo tempo:

- PR aberto, fora do draft, com base em `main` e branch no próprio repositório;
- CI verde no commit atual;
- veredito `APPROVED` desse mesmo commit. Um commit novo exige nova revisão.

O workflow dispara quando o CI termina com sucesso ou quando o comentário `devflow-review:` chega ao PR, e confere tudo de novo antes do merge. `review_task` tenta publicar esse comentário sozinho: se falhar, o veredito continua registrado, a resposta traz `commentError` e o merge automático só acontece depois que o operador publicar o comentário à mão. Se der certo, o workflow dispara na hora. Por isso, aprovar um PR que já está fora do draft e com CI verde **publica em produção**.

Depois do merge, `deploy.yml` roda o CI de novo, confere se todos os commits desde o último deploy vieram de PR mergeado em `main`, aplica as migrações do banco e publica o Worker. A tag `deployed/production` marca o último commit publicado.

Se o deploy falhar, o GitHub avisa em `POST /webhooks/github` (evento *Workflow runs*, que precisa estar ativo no webhook do repositório). O devflow-cloud então:

1. abre um aviso ao operador;
2. cria uma tarefa de correção `heavy` no projeto que originou o commit, para a família que o implementou ou, se ela não puder assumir, para outra disponível;
3. mantém uma correção aberta por vez e no máximo três entre dois deploys com sucesso. Depois disso, fica só o aviso.

A correção segue o fluxo normal, com PR, revisão e saída do draft. Ela normalmente já nasce com responsável; nesse caso, o executor local só a pega com `--assigned`. Se o commit não pertencer a uma tarefa, só o aviso é aberto. Um deploy com sucesso resolve o aviso, zera a contagem e encerra a correção que ninguém começou.

## 5. Entrega final

O servidor não marca o projeto como finalizado nem envia notificação. Na prática, ele termina quando `project_status` mostra todas as tarefas em `COMPLETE`; quem confere isso é uma pessoa ou o agente da última tarefa. O agente que faz a validação final entrega o resumo ao usuário neste formato:

```markdown
**Resultado:** o que mudou para quem usa, em uma ou duas frases.
**PRs:** links dos PRs mergeados em `main`.
**Deploy:** URL publicada e link da execução do deploy.
**Relatório:** docs/REPORT.md
**Verificado:** testes e conferências feitos, com o resultado.
**Pendente:** o que não foi verificado ou depende do usuário. Omitir se não houver.
```

O resumo nunca inclui tokens, senhas ou dados pessoais. PR aprovado mas não publicado deve aparecer em **Pendente**, não como entregue.
