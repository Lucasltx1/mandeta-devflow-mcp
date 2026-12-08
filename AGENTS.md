# extensao-mcp
Roteador automático de tarefas para o ecossistema MCP (devflow-cloud) na nuvem da Cloudflare (Workers + D1 + KV), distribuindo trabalho entre agentes principais e externos (ex: GitHub Copilot) por especialidade, complexidade e cota, com revisão cruzada obrigatória.
Stack: TypeScript, Cloudflare Workers (wrangler), Cloudflare D1, Cloudflare KV, HTML/CSS/JS vanilla

## Comandos
- Rodar: <definir>
- Testes: <definir>

## Estrutura
- src/: codigo da aplicacao
- tests/: testes
- docs/SPEC.md: especificacao (o que construir)
- docs/PLAN.md: plano gerado de tasks.json (nao editar a mao)
- tasks.json: estado das tarefas (fonte da verdade)

## Convencoes
- Seguir os padroes da stack escolhida

## Fluxo de trabalho (MCP devflow)
1. next_task(project="extensao-mcp", agent="<seu agente>") devolve so a sua proxima tarefa
2. Implemente somente essa tarefa e rode a verificacao indicada
3. complete_task(...) com status COMPLETE, PARTIAL ou BLOCKED e relatorio curto
4. Sem o MCP disponivel: leia docs/PLAN.md e docs/SPEC.md e siga a ordem do plano
