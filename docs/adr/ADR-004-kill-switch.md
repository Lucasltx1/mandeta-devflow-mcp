# ADR-004: Semântica do Kill Switch no Contrato V3

- **Status:** Aceito
- **Data:** 2026-12-21
- **Contexto:** `BudgetPolicySchema` (`src/contracts/v3.ts`) declara `killSwitchEnabled: z.boolean()`, e `AgentRouter.route` (`src/services/agent-router.ts`) retorna `null` quando `policy.killSwitchEnabled` é `true`. Faltava formalizar o alcance, a permissão de acionamento e o efeito sobre execuções já iniciadas.

## Decisão

1. **Alcance (projeto inteiro):** `killSwitchEnabled` é uma política no nível de `projectId` (`BudgetPolicySchema`). Quando `true`, nenhum agente é roteado para o projeto (`AgentRouter.route` retorna `null`), bloqueando novos roteamentos independentemente de capacidades, orçamento restante ou nível de autonomia.
2. **Quem pode ligar e desligar (operador):** Apenas o operador autorizado pode ativar ou desativar `killSwitchEnabled`. Agentes e fluxos automáticos não têm permissão para alterar essa flag.
3. **Efeito sobre execuções já iniciadas:** O kill switch atua na porta de entrada de roteamento (`AgentRouter.route`), impedindo novos roteamentos. Execuções já iniciadas e em andamento não são abortadas automaticamente pelo router quando a flag é ligada; caso seja necessário interromper uma execução ativa, o operador deve cancelá-la explicitamente.

## Consequências

- O comportamento atual do `AgentRouter` permanece inalterado, sem mudança de versão do contrato (`CONTRACT_VERSION = 3`).
- Consumidores do schema passam a ter a semântica documentada diretamente em `BudgetPolicySchema.shape.killSwitchEnabled.description`.
