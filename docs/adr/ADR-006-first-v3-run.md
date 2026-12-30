# ADR-006: Primeiro fluxo V3 de ponta a ponta

- **Status:** Aceito
- **Data:** 2026-12-22
- **Contexto:** o contrato V3 (`src/contracts/v3.ts`), o `AgentRouter`, o Model Gateway, os artefatos em R2 e o orchestrator no Render existem, mas nada os liga. Falta definir o menor fluxo real, sem custo e capaz de sobreviver a quedas dos dois lados.

## Decisão

Um run gera **um texto** a partir de uma tarefa do DevFlow e grava esse texto como um artefato. Não há sandbox, edição de código nem uso de ferramentas pelo modelo.

1. **O D1 guarda o estado oficial do run.** O orchestrator decide quando avançar; o Worker decide se pode e executa a etapa. O checkpoint no Supabase guarda só IDs e contadores, nunca o prompt ou o texto gerado.
2. **Cada avanço é uma chamada curta e idempotente.** Se o Render dormir ou reiniciar, o run continua da última etapa gravada no D1.
3. **Um texto gravado no D1 nunca é gerado de novo.**
4. **O fluxo nasce desligado** (`V3_RUNS_ENABLED` ausente ou diferente de `"true"`).

### Operações usadas

São as de `ExecutionGatewaySchemas`, sem operação nova:

| Operação | Uso neste fluxo |
|---|---|
| `start` | Cliente → Worker: cria o run. Worker → orchestrator: entrega o run para execução. |
| `status` | Cliente → Worker: lê o estado. |
| `cancel` | Cliente → Worker: pede o cancelamento. |
| `checkpoint` | Orchestrator → Worker: devolve o ID da última etapa gravada. |
| `resume` | Orchestrator → Worker: executa **a etapa seguinte** ao `checkpointId` informado e devolve o estado. |
| `collect_artifacts` | Cliente → Worker: lista os metadados do artefato (ferramenta existente). |
| `heartbeat` | Não é usada: a reserva da etapa é do próprio Worker e dura mais que a etapa. |

A geração usa `ModelGatewaySchemas.generate` dentro do Worker, em `createModelGateway`. O orchestrator não chama o modelo e não recebe o texto.

## Etapas e estados

`checkpointId` é a última etapa concluída:

| `checkpointId` | O que já está gravado | O que `resume` faz a seguir |
|---|---|---|
| `admitted` | Run, prompt e orçamento reservado | Gera o texto |
| `generated` | Texto e uso real no D1 | Grava o artefato no R2 |
| `closing` | Resultado final decidido | Liquida o orçamento e encerra o run |

O estado do contrato é derivado disso: `queued` (nenhuma etapa foi tomada ainda), `running` (etapa tomada, com prazo válido), `checkpointed` (entre etapas, ou com o prazo da etapa vencido) e, no fim, `succeeded`, `failed` ou `cancelled`. **O estado final só é gravado depois da liquidação**, portanto um run encerrado não tem reserva presa.

Um `resume` com um `checkpointId` que já ficou para trás não executa nada e devolve o estado atual.

O contrato só devolve o estado. O motivo de uma falha, as tentativas e um cancelamento pendente ficam na linha do run no D1 e no log, para o operador.

### Admissão (`start`)

1. Projeto e permissões vêm da credencial, como em `resolveRoutingContext`. O operador informa o projeto.
2. `taskId` é o número da tarefa no projeto. O `start` do contrato não leva prompt, então o Worker monta o texto com título, descrição e critérios da tarefa, mais os arquivos do repositório que ela aponta ([abaixo](#arquivos-no-prompt)), e guarda essa cópia no run. Editar a tarefa ou os arquivos depois não muda o run.
3. O contrato também não leva capacidade nem autonomia. Este fluxo usa valores fixos: capacidade `text-generation` e autonomia `0`. A concessão da credencial, o projeto e o agente no registro precisam ter essa capacidade. O `AgentRouter` recebe só a estimativa do `agentId` pedido. Se ele não puder ser escolhido, ou se `runtimeId` e `workerId` não forem os do registro, o pedido é recusado. A tentativa de circuito é devolvida com `finish("cancelled")`, como já faz `route_agent`.
4. O run é criado por um único `INSERT` condicional, que confere junto os limites de runs ativos e por dia. Um índice único parcial garante um run ativo por projeto. A linha guarda a família que iniciou, o agente, o modelo e a política.
5. O orçamento é reservado pelo `runId` (tarefa 6) e um `UPDATE` condicional passa o run para `admitted`. Se o run já tiver sido encerrado nesse intervalo, o próprio `start` libera a reserva. A tarefa 6 deve recusar uma reserva para um `runId` já liquidado ou liberado, para cobrir também a queda nesse ponto.
6. O Worker responde ao cliente e entrega o run ao orchestrator em `ctx.waitUntil`.

O `agentId` do `start` diz quem executa o run, não quem faz o pedido. Quem pede vem da credencial, por isso o operador não precisa de `on_behalf`. O orçamento é do projeto, não do agente.

Se a queda ocorrer entre criar o run e reservar, repetir o `start` continua de onde parou. O cron encerra como `failed` um run parado nesse ponto há mais de 10 minutos.

### Arquivos no prompt

O primeiro run recebeu só o texto da tarefa e o modelo inventou os comandos. Agora o `start` também envia arquivos (`src/services/run-context.ts`):

- **Quais:** os de `files` da tarefa e depois os caminhos citados no texto dela, lidos da branch padrão. São até 6 arquivos e 40 chamadas ao GitHub. Para dar contexto ao modelo, cite o arquivo na descrição.
- **Quanto:** o que sobra dos 24.000 bytes depois do texto da tarefa, dividido entre eles. O que um arquivo pequeno não usa vai para os maiores. Um arquivo que não cabe entra só com o começo. Por isso a reserva por run não muda.
- **O que o modelo vê:** cada arquivo em um bloco com marcador aleatório. O corte, o arquivo que ainda não existe e o que ficou de fora vêm anotados. A instrução é usar só esses fatos e declarar o que falta, sem adivinhar.
- **O que nunca entra:** o que o filtro do índice semântico recusa, como `.env`, chaves, binários e texto com credencial.
- **Falhas:** se o GitHub não responder, o `start` falha e nada é criado nem cobrado. Se o projeto for de outro repositório, os arquivos aparecem como indisponíveis.

Isso reduz a invenção, mas não a impede: o documento continua precisando de revisão.

### Geração

1. O Worker toma a etapa com um `UPDATE` condicional: grava um token de posse, um prazo de 120 s, soma uma tentativa e **já lança o custo máximo dessa tentativa**.
2. Pede uma rota nova ao `AgentRouter`, porque o `finish` da rota só existe em memória e o circuito pode ter mudado. O saldo informado ao roteador é o valor **reservado para este run**; usar o saldo do projeto descontaria a reserva duas vezes. Agente, capacidade e política vêm da linha do run, não da credencial do orchestrator. O roteador deste fluxo usa `probeTimeoutMs` de 90 s, maior que os 60 s do modelo; com o padrão de 30 s, uma geração lenta e bem-sucedida reabriria o circuito.
3. Sem rota (circuito aberto, agente desligado), desfaz a tentativa e o lançamento, porque nada foi chamado.
4. Com o texto, grava em um só `UPDATE`, condicionado ao token de posse: texto, uso real no lugar do custo máximo e `generated`.
5. Só então chama `finish("success")`. Se a chamada ao modelo falhar, libera a etapa e chama `finish("provider_failure")`, para o circuito contar a falha. Se o próprio `finish` falhar, registra no log e segue.

Se a chamada ao modelo falhar ou o Worker cair no meio, o custo máximo continua lançado. Não há como saber se o provedor consumiu, e o ADR-005 proíbe liberar gasto que pode ter ocorrido.

### Gravação e encerramento

- O artefato tem ID fixo `output` e tipo `text/markdown`. Repetir a gravação cria uma versão nova que substitui a anterior (`createArtifactStore.put`), então o run lista no máximo um artefato.
- O encerramento liquida pelo valor lançado, de forma idempotente por `runId`, libera a sobra, apaga do D1 o prompt e o texto e grava o estado final.

## Chamadas entre serviços

| Direção | Rota | Credencial | Timeout | Nova tentativa |
|---|---|---|---|---|
| Cliente → Worker | `/mcp`: `start`, `status`, `cancel` | Operador ou agente com concessão no projeto. A credencial somente leitura não acessa. | O do cliente | O cliente repete com o mesmo `requestId` |
| Worker → orchestrator | `POST /v3/runs/start` | `ORCHESTRATOR_AUTH_TOKEN`, igual nos dois lados | 25 s no `start`; 90 s no cron | Repetir o `start` ou o cron de 30 min, até o prazo do run |
| Orchestrator → Worker | `POST /v3/orchestrator/checkpoint` | `V3_ORCHESTRATOR_TOKEN`, diferente de todas as outras | 15 s | 3 tentativas, com espera de 2 s e 8 s |
| Orchestrator → Worker | `POST /v3/orchestrator/resume` | `V3_ORCHESTRATOR_TOKEN` | 115 s: mais que a geração, menos que a posse da etapa | 3 tentativas, com espera de 2 s e 8 s; se o estado for `running` ou a etapa não avançar, espera 15 s e tenta de novo, até 12 vezes por entrega |
| Worker → Workers AI | binding `AI`, pelo Model Gateway | Binding | 100 s, passado em `timeoutMs` (o padrão é 30 s). Eram 60 s, e o run `teste-20261228-1`, com o prompt quase no limite, falhou nas duas tentativas | Até 2 gerações por run, cada uma em um `resume` |
| Worker → R2 | binding `V3_ARTIFACTS` | Binding | Prazo da etapa (120 s) | Até 3 gravações por run, cada uma em um `resume` |

Regras comuns:

- URLs só `https`, redirecionamento nunca seguido (no Worker, `redirect: "manual"`; qualquer 3xx é falha), corpo de até 64 KB, validação pelo contrato na entrada e na resposta.
- Só repetir em falha de rede, timeout, 429 e 5xx. Os outros 4xx encerram a tentativa.
- O Worker só considera o run entregue com `202` e JSON válido. Durante o cold start, o Render pode responder com uma página de espera.
- Esses dois tokens não aparecem em log, erro ou resposta. Quem grava os dois é o operador.
- `V3_ORCHESTRATOR_TOKEN` só abre as duas rotas acima. Ela não acessa `/mcp`. Se ela repetir um token do `/mcp`, essas rotas e o `/mcp` respondem `500` até a correção. O corpo apenas localiza o run: `projectId` e `runId` precisam corresponder a um run ativo no D1, e agente, modelo e limites vêm sempre dessa linha. Um run encerrado ou inexistente responde o mesmo `404`.

## Sequência

```mermaid
sequenceDiagram
    actor C as Cliente MCP
    participant W as Worker
    participant D as D1
    participant O as Orchestrator (Render)
    participant M as Workers AI
    participant R as R2
    C->>W: start(requestId, runId, taskId, agente)
    W->>D: cria run, reserva orçamento, admitted
    W-->>C: queued
    W->>O: start (acorda o Render)
    O-->>W: 202
    O->>W: checkpoint
    W-->>O: admitted
    O->>W: resume(admitted)
    W->>D: toma a etapa e lança o custo máximo
    W->>M: generate
    M-->>W: texto e uso
    W->>D: texto, uso real, generated
    W-->>O: checkpointed
    O->>W: resume(generated)
    W->>R: grava o artefato output
    W->>D: closing
    W-->>O: checkpointed
    O->>W: resume(closing)
    W->>D: liquida e grava succeeded
    W-->>O: succeeded
    C->>W: status e collect_artifacts
```

## Retomada

- **O grafo começa sempre perguntando** `checkpoint` ao Worker e depois alterna `resume` e `checkpoint` até o estado final ou `404`. O `thread_id` é `projectId:runId`. Perder o Supabase não perde o run: uma thread nova recomeça pela pergunta.
- **Sem avanço, o grafo espera.** Se o `checkpointId` for o mesmo depois de um `resume` (circuito aberto, por exemplo), ele espera 15 s, como em `running`. São até 12 esperas por entrega: 3 minutos, mais que os 120 s de posse da etapa. Depois disso, a entrega termina e o cron assume.
- O orchestrator responde `202` e trabalha em segundo plano por no máximo 10 minutos por entrega, abaixo dos 15 minutos sem tráfego de entrada que fazem o Render dormir.
- **O cron de 30 minutos** entrega de novo os runs ativos sem etapa em execução (ou com o prazo da etapa vencido) e parados há mais de 5 minutos, até 3 por execução. Repetir o `start` com o mesmo `requestId` faz o mesmo na hora.
- Duas instâncias do orchestrator ao mesmo tempo (troca de versão) não duplicam trabalho: só uma toma a etapa no D1.
- **Prazo:** 2 horas após a admissão. Depois disso o próprio cron encerra o run como `failed`, sem depender do orchestrator. A reserva da tarefa 6 deve expirar em 24 horas ou mais, para nunca vencer com o run vivo.

## Idempotência

- `start`: `requestId` e `runId` são únicos por projeto. Mesmo `requestId` com o mesmo conteúdo devolve o run existente; com conteúdo diferente, ou `runId` já usado por outro pedido, responde `conflict`.
- `runId` aceita até 64 caracteres, para caber nos IDs derivados.
- `resume` usa `requestId` derivado de `runId` e da etapa; `checkpoint`, que ainda não conhece a etapa, só de `runId`. Quem garante a execução única é a posse da etapa no D1.
- `cancel` repetido devolve o estado atual.

## Cancelamento e kill switch

- Depois que o resultado foi decidido (`closing`), o cancelamento não muda nada: `cancel` devolve o estado atual.
- Em `admitted` ou `generated`, sem etapa em execução, o Worker vai direto para `closing` com resultado `cancelled`: libera o que não foi usado e descarta o texto. Se alguma gravação já tiver sido tentada, exclui o `output` antes de encerrar. Um run cancelado nunca lista artefato.
- Com uma **geração** em andamento, o pedido fica registrado. A chamada ao modelo não é interrompida. Quando ela termina, o uso é registrado, o texto é descartado e o run é cancelado.
- Com uma **gravação** em andamento, ela termina e o run acaba em `succeeded`. Se a gravação cair, vale a regra anterior quando o prazo da etapa vencer.
- O operador cancela qualquer run. Um agente cancela só os que a própria família iniciou.
- **Kill switch (ADR-004):** impede novos runs e não interrompe os já admitidos. Por isso a rota pedida na geração usa a política gravada na admissão. Para parar um run ativo, o operador o cancela.
- `V3_RUNS_ENABLED` desligado também só impede novos runs; os ativos terminam. Para uma parada total, remover `V3_ORCHESTRATOR_TOKEN` do Worker: nenhuma etapa avança e o cron encerra os runs no prazo.

## Limites do fluxo

| Item | Valor |
|---|---|
| Prompt | 24.000 bytes UTF-8, em 2 mensagens. Acima disso, `start` recusa o texto da tarefa, sem cortar. Só os arquivos são cortados. |
| Saída | 2.048 tokens |
| Gerações por run | 2 |
| Gravações por run | 3 |
| Runs ativos por projeto | 1 |
| Runs por dia (UTC), no total | 10 |
| Modelo | `@cf/ibm-granite/granite-4.0-h-micro` ou, desde 2026-12-30, `@cf/google/gemma-4-26b-a4b-it` |

**Modelo.** É o mais barato entre os disponíveis consultados e não gasta saída com raciocínio. É pequeno: serve para provar o fluxo, não para medir qualidade. Trocar de modelo é mudar o registro e o preço no adapter. O `llama-3.1-8b-instruct-fp8-fast` foi descartado porque a página do modelo o mostra como indisponível, embora a tabela de preços ainda o liste. A tarefa 7 deve conferir o modelo de novo e confirmar o formato da resposta pelo binding.

**Segundo modelo (2026-12-30).** Cinco runs do Granite com tarefas curtas cumpriram 5 dos 18 itens pedidos: ele omitiu itens e errou a lógica do código. O `gemma-4-26b-a4b-it` entrou para repetir as mesmas tarefas em `mandeta-devflow-v3-quality` e cumpriu 16 dos 18, em 6 a 11 segundos por run e por 1.288 milionésimos de dólar no total. Por isso passa a valer também em `mandeta-devflow-v3-operation`; o Granite continua como alternativa. Foram cinco tarefas curtas, uma vez com cada modelo: o resultado não garante o mesmo em documentos longos. Um dos dois erros do Gemma foi dizer que o arquivo não trazia uma informação que ele traz, então o documento precisa de conferência. Escolha entre os modelos que não exigem plano pago: é o mais barato em Neurons entre os maiores consultados (`gpt-oss-20b`, `gpt-oss-120b`, `mistral-small-3.1-24b`, `llama-4-scout` e `llama-3.3-70b`), e a Cloudflare o indica para substituir modelos retirados. Dois da tabela de preços custam menos e ficaram de fora: o `glm-4.7-flash`, que a Cloudflare indica para chamadas de ferramentas, e o `qwen3-30b-a3b-fp8`, cuja página não abriu na consulta. Ele pode raciocinar antes de responder, e isso conta como saída; por isso o Worker envia `chat_template_kwargs: { enable_thinking: false }`. É a forma do [exemplo oficial da Cloudflare](https://developers.cloudflare.com/workers-ai/get-started/workers-wrangler/#3-run-an-inference-task-in-your-worker) com este modelo. No primeiro run em produção, os tokens de saída cobrados corresponderam ao texto entregue, sem sinal de raciocínio.

**Reserva por run.** Os valores deste parágrafo são do Granite; os do Gemma vêm em seguida. Cada tentativa reserva no máximo 26.080 tokens: 24.000 bytes de prompt (até um token por byte), 32 de formatação e 2.048 de saída. Isso equivale a 638 milionésimos de dólar pelo preço de tabela e a cerca de 58 Neurons. Com duas tentativas, o run reserva **52.160 tokens e 1.276 milionésimos de dólar**; `maxTokensPerRun` e `maxCostUsdMicrosPerRun` precisam ser pelo menos isso. No Gemma, os tokens são os mesmos, e o custo máximo é de 3.018 milionésimos de dólar por tentativa (cerca de 274 Neurons) e **6.036 por run**. O Worker calcula a reserva pelo modelo gravado no run (`runReservation`).

**Cota gratuita.** Dez runs no pior caso usam cerca de 1.160 Neurons com o Granite, 12% dos 10.000 diários, ou 5.490 com o Gemma, 55%. A cota é da conta e também atende o SuperAI e os embeddings. Quando acaba, a geração falha; não há provedor pago de reserva. O custo é registrado pelo preço de tabela mesmo quando a cota gratuita cobre o uso.

## Falhas

| Momento | O que acontece | Reserva | Artefato |
|---|---|---|---|
| Kill switch, sem rota ou limite diário no `start` | Recusado, nenhum run criado | Nenhuma | Nenhum |
| Sem saldo na reserva | `failed` | Nenhuma | Nenhum |
| Queda entre criar o run e reservar | Repetir o `start` continua; senão, `failed` em 10 min | Liberada, se chegou a existir | Nenhum |
| Render dormindo ou fora do ar | O cron entrega de novo até o prazo; depois, `failed` | Liberada menos o já lançado | Nenhum |
| Orchestrator reinicia entre etapas | Retoma da etapa gravada no D1 | Mantida | Inalterado |
| Supabase pausado ou perdido | O serviço não sobe; igual a Render fora do ar. Se voltar sem a thread, recomeça pela pergunta | Mantida até o prazo | Inalterado |
| Circuito aberto antes da geração | Nada é chamado; tenta de novo depois | Mantida, sem lançamento | Nenhum |
| **Queda antes** de chamar o modelo, com a etapa já tomada | O prazo de 120 s vence; conta como tentativa | Custo máximo da tentativa lançado | Nenhum |
| **Queda durante** a geração, timeout ou erro do provedor | Nova geração se restar tentativa; senão, `failed` | Custo máximo da tentativa lançado | Nenhum |
| **Queda depois** da geração, antes de gravar no D1 | O texto se perde; igual à linha anterior | Custo máximo da tentativa lançado | Nenhum |
| Resposta cortada no limite de saída: o provedor informa `finish_reason` igual a `length` ou, sem esse campo, uma contagem de saída que atinge os 2.048 tokens pedidos | `failed` com `output_truncated`, sem nova geração: o mesmo prompt tende a ser cortado de novo | Uso informado pelo provedor liquidado; a contagem que faltar entra pela estimativa máxima do Model Gateway | Nenhum |
| Queda depois de gravar o texto no D1 | Grava o artefato sem gerar de novo | Uso real lançado | Gravado na retomada |
| Gravação no R2 com resultado incerto | Grava nova versão, até 3 vezes; senão, `failed` | Uso real liquidado | `output` excluído em caso de `failed` |
| Cota de artefatos cheia | `failed` | Uso real liquidado | Nenhum |
| Queda depois do R2, antes de `closing` | Grava de novo; a versão anterior é substituída | Uso real lançado | Um só `output` |
| Falha na liquidação | Continua em `closing`; o cron repete, mesmo depois do prazo | Mantida até liquidar | Inalterado |
| Uso real acima do reservado | Registra o valor real; novas reservas podem ser bloqueadas (tarefa 6) | Liquidada pelo valor real | Gravado normalmente |
| Resposta atrasada de uma etapa cujo prazo venceu | Recusada pelo token de posse. Na gravação, a reserva da versão já exige a posse | O custo máximo já lançado permanece | Inalterado |

O motivo da falha é gravado como código curto, sem mensagem do provedor, prompt ou credencial.

## Limites das plataformas

Consultados em 2026-12-22.

| Plataforma | Limite | Efeito no desenho |
|---|---|---|
| [Workers AI, preços](https://developers.cloudflare.com/workers-ai/platform/pricing/) | 10.000 Neurons por dia sem custo, renovados às 00:00 UTC; acima disso as operações falham | Teto de 10 runs por dia |
| [Workers AI, preços](https://developers.cloudflare.com/workers-ai/platform/pricing/) | `granite-4.0-h-micro`: US$ 0,017 e US$ 0,112 por milhão de tokens; 1.542 e 10.158 Neurons | Cálculo da reserva |
| [Workers AI, preços](https://developers.cloudflare.com/workers-ai/platform/pricing/) (2026-12-30) | `gemma-4-26b-a4b-it`: US$ 0,10 e US$ 0,30 por milhão de tokens; 9.091 e 27.273 Neurons | Cálculo da reserva |
| [Workers AI, modelo](https://developers.cloudflare.com/workers-ai/models/granite-4.0-h-micro/) | Janela de 131.000 tokens | O prompt máximo cabe |
| [Workers AI, modelo](https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/) (2026-12-30) | Janela de 256.000 tokens | O prompt máximo cabe |
| [Workers AI, limites](https://developers.cloudflare.com/workers-ai/platform/limits/) | 300 requisições por minuto em geração de texto | Folga ampla |
| [Workers Free](https://developers.cloudflare.com/workers/platform/limits/) | 10 ms de CPU por requisição e por cron; 50 subrequests por invocação; 100.000 requisições por dia | Uma etapa por requisição; esperar o modelo não conta como CPU |
| [Workers Free](https://developers.cloudflare.com/workers/platform/limits/) | `waitUntil` vai até 30 s após a resposta; o cron, até 15 min | 25 s no `start` e 90 s no cron |
| [D1 Free](https://developers.cloudflare.com/d1/platform/limits/) | 50 consultas por invocação; linha de até 2 MB | Até 3 runs por cron; o texto cabe na linha do run |
| [Render Free](https://render.com/docs/free) | Dorme após 15 min sem tráfego de entrada; leva cerca de 1 min para subir; pode reiniciar a qualquer momento; 750 h por mês | Etapas curtas, 10 min por entrega e estado fora do Render |
| [Supabase Free](https://supabase.com/pricing) | Pausa após 1 semana de pouca atividade; 500 MB de banco | O Supabase não é a fonte oficial e não guarda textos |

As páginas consultadas do Render não informam um tempo máximo de resposta HTTP, por isso nenhuma chamada depende de resposta longa.

## Consequências

- No caminho normal, o run termina em poucos minutos. Se a primeira entrega falhar, a seguinte pode levar até 30 minutos, a menos que alguém repita o `start`.
- Uma queda no meio da geração pode custar uma segunda geração. É o preço de não perder o run; o limite de duas mantém o gasto dentro da reserva.
- `collect_artifacts` devolve só metadados. **Nenhuma ferramenta mostra o texto gerado**; o operador o lê direto no R2. Uma ferramenta de leitura fica para depois, pois expõe conteúdo gerado e exige decisão própria.
- O texto gerado e o conteúdo da tarefa são dados não confiáveis: o fluxo não executa nem interpreta nenhum dos dois.

## A conferir na implementação

- A tarefa 6 ainda não existe. Este fluxo depende dela para reservar, liquidar e liberar por `runId` de forma idempotente, e para expirar reservas só depois de 24 horas.
- Se a requisição abortada em 25 s basta para acordar o Render. Se não bastar, o cron cobre.
- CPU por etapa no Worker implantado, contra os 10 ms do plano gratuito.
- Total de consultas D1 do cron somando o ciclo do SuperAI, a vigilância diária (tarefa 2) e a manutenção de artefatos (tarefa 4).

## Decisões da implementação no Worker (tarefa 7)

- **Cron:** a retomada roda nos minutos 7 e 37, no mesmo Cron Trigger da manutenção de artefatos (`7,17,37 * * * *`). Cada disparo é uma invocação própria, com 50 consultas D1 só para ele, e não ocupa mais um dos 5 crons do plano Free.
- **Redirecionamentos:** a entrega usa `redirect: "manual"` e recusa o 3xx. O runtime dos Workers rejeita `"error"`.
- **Valor lançado:** a linha do run guarda o valor oficial, lançado no mesmo `UPDATE` que toma a etapa. Uma cópia vai para `v3_budget_runs` antes de chamar o modelo, e a liquidação usa o valor do run.
- **Identificadores do registro:** provedor `workers-ai`, modelo `granite-4.0-h-micro`, agente com a capacidade `text-generation`.
- **Texto vazio** conta como falha de geração.
- **Ainda não conferido:** CPU por etapa, resposta real do modelo pelo binding e o tempo para acordar o Render. Dependem do primeiro run em produção.

## Decisões da implementação no orchestrator (tarefa 8)

- **Reinício:** o serviço não procura runs interrompidos ao subir. Ele espera a próxima entrega do Worker, que é quem sabe o que ainda está ativo.
- **Repetição na mesma instância:** a segunda entrega responde `202` com `running` e não abre outra execução.
- **Entregas simultâneas:** até 10 por instância, o mesmo número de runs por dia. Acima disso, `503`, e o cron tenta de novo.
- **Configuração ausente** desliga só a rota de runs; `/health` e `/status` continuam funcionando.

## Alternativas rejeitadas

- **O Worker conduzir tudo pelo cron.** Dispensaria o orchestrator, mas contraria o ADR-001, não prova a integração e avança só a cada 30 minutos.
- **O orchestrator receber o texto e gravar o resultado.** Levaria prompt e texto ao Supabase e deixaria a retomada dependente dele.
- **Gerar e gravar o artefato em uma só etapa.** Uma falha no R2 obrigaria a gerar de novo.
- **Uma fila nova para as entregas.** Reduziria a espera de 30 minutos, mas acrescenta infraestrutura. Pode ser revista se a espera incomodar.

## Aprovação do operador

Aprovada pelo operador em 2026-12-22, sem ressalvas, na versão do commit `fc6b25f`.
