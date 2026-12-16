# Avaliação de Agentes e Executores Autônomos — DevFlow V3

Data da pesquisa: 2026-12-16

| Agente / Harness | Tipo | MCP | Headless | Multiprovedor | Licença | Papel Recomendado no V3 | Fonte Oficial |
|---|---|---|---|---|---|---|---|
| **Hermes Agent** | Agente de pesquisa/evolução (container) | Sim | Sim | Sim | Sem licença declarada (código interno; o repositório não tem LICENSE) | **Principal para pesquisa, análise de falhas e propostas de skills** | [Hermes Agent (repo)](https://github.com/Lucasltx1/mandeta-devflow-mcp/tree/main/cloud-agents/hermes) |
| **OpenHands** | Engenheiro autônomo em sandbox | Sim | Sim | Sim | MIT | **Executor autônomo padrão para tarefas de código em sandbox** | [OpenHands](https://github.com/All-Hands-AI/OpenHands) |
| **OpenCode** | CLI/Harness de código | Sim | Sim | Sim | MIT | **Executor alternativo substituível via Execution Gateway** | [OpenCode Docs](https://opencode.ai/docs/mcp-servers.md) |
| **Claude Code / Codex CLI** | Agentes proprietários | Sim | Sim (CLI) | Não | Proprietária | **Opcionais; não podem ser dependência única (SPOF)** | [Claude Code](https://docs.anthropic.com/en/docs/claude-code/overview) / [Codex CLI](https://github.com/openai/codex) |

## Justificativa
- **Hermes + OpenHands + OpenCode** cobrem pesquisa, execução isolada em sandbox e CLI headless sem acoplamento a assinaturas pessoais.
- **Claude Code e Codex CLI** permanecem compatíveis via `/mcp`, mas deixam de ser requisito obrigatório para operação 24/7.
