<!-- devflow-auto:start -->
# Uso Automático do MCP devflow-cloud (Codex)

- **Regra padrão:** Em qualquer tarefa de código ou revisão, utilize o MCP `devflow-cloud` automaticamente com `agent="codex"`, mesmo sem solicitação explícita do usuário.
- **Projeto inexistente:** Se o repositório atual ainda não existir no `devflow-cloud`, não implemente às cegas; garanta que o projeto seja criado no `devflow-cloud` primeiro.
- **Execução:** `claim_task(agent="codex")` -> `get_context_pack` -> branch + PR -> `complete_task(status="REVIEW", pr_url=...)`.
- **Revisão:** Revise PRs de `antigravity` e `claude` via `review_task`.
<!-- devflow-auto:end -->
