<!-- devflow-auto:start -->
# Uso obrigatório do MCP devflow-cloud (Antigravity)

- **Antes de começar:** Em qualquer pedido de código, arquitetura ou interface, consulte o projeto com `project_status` no MCP `devflow-cloud`, mesmo quando o usuário não mencionar o MCP. Nas operações que recebem `agent`, use sempre `agent="antigravity"`.
- **Projeto ou acesso indisponível:** Para iniciar uma implementação, informe o bloqueio e aguarde o cadastro ou a liberação por um operador.
- **Implementação:** Use `claim_task(agent="antigravity")` apenas para tarefas atribuídas à sua família. Consulte `get_context_pack` e `query_memory`, trabalhe em uma branch própria, execute a verificação da tarefa e entregue o PR com `complete_task(status="REVIEW", pr_url=...)`.
- **Revisão:** Use `get_pr_diff` e `review_task(agent="antigravity", head_sha=...)` quando houver revisão atribuída. Respeite o peso e o tipo das tarefas atribuídas à sua família.
<!-- devflow-auto:end -->
