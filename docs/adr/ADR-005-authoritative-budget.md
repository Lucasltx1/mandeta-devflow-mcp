# ADR-005: Orçamento Autoritativo para Despacho V3

- **Status:** Aceito
- **Data:** 2026-12-22
- **Contexto:** Antes desta implementação, no roteamento V3 (`src/mcp/access.ts` e `src/services/agent-router.ts`), `remainingBudget` era um valor estático lido da configuração `V3_ROUTING_CONFIG` e não diminuía com o uso. A ferramenta `route_agent` apenas recomenda um agente com base na política e nas estimativas configuradas; ela não executa nem consome orçamento.

## Decisão

1. **Reserva contra estado autoritativo:** Qualquer despacho de execução V3 futuro deve reservar orçamento contra um estado autoritativo persistente (D1 ou Durable Object) antes de iniciar a execução, em vez de depender apenas do `remainingBudget` estático da configuração.
2. **Armazenamento em D1:** uma linha por run em `v3_budget_runs` (`migrations/0026_v3_budget.sql`), usada só por `src/services/run-budget.ts`. O D1 executa uma escrita por vez, e a conferência do saldo e a reserva são um único comando, então reservas simultâneas não passam do limite. Um Durable Object daria a mesma garantia, mas criaria um segundo lugar para o estado do run, que fica no D1 (ADR-006).
3. **O valor configurado é o limite total do projeto.** `remainingBudget` em `V3_ROUTING_CONFIG` mantém o nome e o formato, mas passa a ser o limite. O saldo é esse limite menos o que os runs cobram. **O limite não se renova por dia ou mês**; para liberar mais orçamento, o operador aumenta o valor.
4. **Operações,** todas idempotentes por projeto e `runId`:

| Operação | Efeito |
|---|---|
| `reserveBudget` | Reserva o pior caso do run. Recusa se faltar saldo em tokens ou em custo, ou se o run já foi encerrado. |
| `recordSpend` | Troca o total que o run pode ter gasto: o pior caso antes de chamar o modelo, o uso real depois. Exige o valor anterior e recusa se outra tentativa já o mudou, para uma resposta atrasada não reduzir o gasto. |
| `settleBudget` | Encerra com o uso real e devolve a sobra. |
| `releaseBudget` | Encerra cobrando só o gasto já gravado. Em um run que nunca reservou, deixa uma marca que recusa uma reserva atrasada. |

5. **Uso acima da reserva é gravado pelo valor real.** Quando tokens ou custo passam do limite, o saldo vai a zero nos dois e novas reservas são recusadas.
6. **Reserva abandonada vence em 24 horas** e passa a cobrar só o gasto gravado. O vencimento é calculado na leitura do saldo e não depende do cron. Uso real que chegue depois disso ainda é gravado.

## Consequências

- `route_agent` usa o saldo real e responde `no_route` quando ele não cobre a estimativa. Ele continua só recomendando: não reserva nem gasta.
- Quem executa um run precisa chamar `recordSpend` antes do modelo e não chamar o modelo se isso for recusado. Sem essa gravação, uma queda no meio pode liberar gasto real. Quem chama também precisa manter o pior caso dentro do que reservou: `recordSpend` não confere isso.
- As linhas não são apagadas, porque o saldo é a soma delas. Com o limite de 10 runs por dia da ADR-006, são cerca de 3.650 linhas por ano.
