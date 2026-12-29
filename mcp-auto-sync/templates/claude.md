<!-- devflow-auto:start -->
# Uso obrigatório do MCP devflow-cloud (Claude Code)

- **Antes de começar:** Em qualquer pedido de código, revisão ou testes, consulte o projeto com `project_status` no MCP `devflow-cloud`, mesmo quando o usuário não mencionar o MCP. Nas operações que recebem `agent`, use sempre `agent="claude"`.
- **Projeto ou tarefa ausente:** Se o projeto não existir ou nenhuma tarefa cobrir o pedido, crie um projeto com SPEC curta e tarefas atribuídas. Pare apenas se o MCP ou a credencial estiver indisponível.
- **Implementação:** Use `claim_task(agent="claude")` apenas para tarefas atribuídas à sua família. Consulte `get_context_pack` e `query_memory`, trabalhe em branch própria, execute a verificação e entregue o PR com `complete_task(status="REVIEW", pr_url=...)`.
- **Revisão:** Consulte `project_status.reviews`; se Claude estiver no nível `heavy`, revise tarefas implementadas por outra família com `get_pr_diff` e `review_task(agent="claude", head_sha=...)`.
- O merge é responsabilidade do operador.
<!-- devflow-auto:end -->
