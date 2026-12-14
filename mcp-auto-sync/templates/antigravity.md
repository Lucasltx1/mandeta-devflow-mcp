<!-- devflow-auto:start -->
# Uso Automático do MCP devflow-cloud (Antigravity)

- **Regra padrão:** Em qualquer tarefa de código, arquitetura ou interface, utilize o MCP `devflow-cloud` automaticamente com `agent="antigravity"`, mesmo sem solicitação explícita do usuário.
- **Projeto inexistente:** Se o repositório atual ainda não estiver cadastrado no `devflow-cloud`, estruture a SPEC e crie o projeto com `create_project` antes de iniciar a implementação.
- **Execução:** `claim_task(agent="antigravity")` -> `get_context_pack` / `query_memory` -> branch + PR -> `complete_task(status="REVIEW", pr_url=...)`.
- **Escopo:** Foque em tarefas `light` de interface (`ui`) e documentação. Nunca atue como outro agente.
<!-- devflow-auto:end -->
