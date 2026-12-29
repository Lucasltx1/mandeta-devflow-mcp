<!-- devflow-auto:start -->
# Uso obrigatório do MCP devflow-cloud (Antigravity)

- **Antes de começar:** Em qualquer pedido de código, arquitetura ou interface, consulte o projeto com `project_status` no MCP `devflow-cloud`, mesmo quando o usuário não mencionar o MCP. Nas operações que recebem `agent`, use sempre `agent="antigravity"`.
- **Projeto ou tarefa ausente:** Se o projeto não existir ou nenhuma tarefa cobrir o pedido, crie um projeto com SPEC curta e tarefas atribuídas. Pare apenas se o MCP ou a credencial estiver indisponível.
- **Implementação:** Use `claim_task(agent="antigravity")` apenas para tarefas atribuídas à sua família. Atue em escopo light de interface e documentação; consulte `get_context_pack` e `query_memory`, trabalhe em branch própria, execute a verificação e entregue o PR com `complete_task(status="REVIEW", pr_url=...)`.
- **Revisão:** Revise itens em `project_status.reviews` de outra família somente se Antigravity estiver no nível `heavy`; use `get_pr_diff` e `review_task(agent="antigravity", head_sha=...)`.
- O merge é responsabilidade do operador.
<!-- devflow-auto:end -->
