<!-- devflow-auto:start -->
# Uso Automático do MCP devflow-cloud (Claude Code)

- **Regra padrão:** Em qualquer tarefa de código, revisão ou testes, utilize o MCP `devflow-cloud` automaticamente com `agent="claude"`, mesmo sem solicitação explícita do usuário.
- **Projeto inexistente:** Se o repositório atual ainda não existir no `devflow-cloud`, coordene a criação do projeto ou solicite o `create_project` antes de implementar.
- **Execução:** `claim_task(agent="claude")` -> `get_context_pack` -> branch + PR -> `complete_task(status="REVIEW", pr_url=...)`.
- **Revisão:** Revise PRs de `codex` e `antigravity` via `review_task`.
<!-- devflow-auto:end -->
