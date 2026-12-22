# ADR-005: Orçamento Autoritativo para Despacho V3

- **Status:** Aceito
- **Data:** 2026-12-22
- **Contexto:** Na implementação atual do roteamento V3 (`src/mcp/access.ts` e `src/services/agent-router.ts`), `remainingBudget` é um valor estático lido da configuração `V3_ROUTING_CONFIG` e não diminui com o uso. Além disso, a ferramenta `route_agent` apenas recomenda um agente com base na política e nas estimativas configuradas; ela não executa nem consome orçamento.

## Decisão

1. **Reserva contra estado autoritativo:** Qualquer despacho de execução V3 futuro deve reservar orçamento contra um estado autoritativo persistente (D1 ou Durable Object) antes de iniciar a execução, em vez de depender apenas do `remainingBudget` estático da configuração.
2. **Armazenamento em aberto:** A escolha entre D1 e Durable Object para manter esse estado autoritativo fica em aberto para definição na implementação do despacho V3.

## Consequências

- O comportamento atual do `route_agent` permanece inalterado: ele continua recomendando agentes usando o `remainingBudget` configurado em `V3_ROUTING_CONFIG`, sem contabilizar consumo.
- A implementação futura do despacho V3 precisará definir o mecanismo de reserva e reconciliação de orçamento (D1 ou Durable Object) antes de habilitar execuções reais.
