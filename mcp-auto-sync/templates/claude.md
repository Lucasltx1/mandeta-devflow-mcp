<!-- devflow-auto:start -->
# Uso obrigatório do MCP devflow-cloud (Claude Code)

- **Antes de começar:** Em qualquer pedido de código, revisão ou testes, consulte o projeto com `project_status` no MCP `devflow-cloud`, mesmo quando o usuário não mencionar o MCP. Nas operações que recebem `agent`, use sempre `agent="claude"`.
- **Projeto ou acesso indisponível:** Para iniciar uma implementação, informe o bloqueio e aguarde o cadastro ou a liberação por um operador.
- **Implementação:** Use `claim_task(agent="claude")` apenas para tarefas atribuídas à sua família. Consulte `get_context_pack` e `query_memory`, trabalhe em uma branch própria, execute a verificação da tarefa e entregue o PR com `complete_task(status="REVIEW", pr_url=...)`.
- **Revisão:** Use `get_pr_diff` e `review_task(agent="claude", head_sha=...)` para as revisões atribuídas de Codex e Antigravity.
<!-- devflow-auto:end -->
