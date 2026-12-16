# Avaliação de Agentes e Executores Autônomos — DevFlow V3

| Agente / Harness | Tipo | MCP | Headless | Multiprovedor | Licença | Papel Recomendado no V3 | Fonte Oficial |
|---|---|---|---|---|---|---|---|
| **Hermes Agent** | Agente de pesquisa/evolução | Sim | Sim | Sim | Open Source | **Principal para pesquisa, análise de falhas e propostas de skills** | [Hermes Agent (repo)](https://github.com/Lucasltx1/mandeta-devflow-mcp/tree/main/cloud-agents/hermes) |
| **OpenHands** | Engenheiro autônomo em sandbox | Sim | Sim | Sim | MIT | **Executor autônomo padrão para tarefas de código em sandbox** | [OpenHands](https://github.com/All-Hands-AI/OpenHands) |
| **OpenCode** | CLI/Harness de código | Sim | Sim | Sim | MIT | **Executor alternativo substituível via Execution Gateway** | [OpenCode Docs](https://opencode.ai/docs/mcp-servers.md) |
| **Claude / Codex / Antigravity** | Agentes proprietários atuais | Sim | Parcial | Não | Proprietária | **Opcionais; não podem ser dependência única (SPOF)** | — |
