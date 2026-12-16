# ADR-002: Execution Gateway e Model Gateway Desacoplados

- **Status:** Aceito
- **Data:** 2026-12-16
- **Contexto:** Acoplar o orquestrador a um único agente ou provedor de LLM cria ponto único de falha (SPOF) e dependência de assinaturas pessoais.
- **Decisão:** Definir contratos versionados para **Execution Gateway** (adapters Hermes, OpenHands, OpenCode) e **Model Gateway** (LiteLLM / OpenAI-compatible / vLLM / Workers AI), com seleção determinística pelo Agent Router e circuit breakers.
- **Consequências:**
  - Qualquer executor ou modelo pode ser substituído sem alterar a lógica dos grafos ou do Control Plane.
  - Falhas de provedor ou cota são tratadas com fallback automático e respeito ao Budget Controller.
