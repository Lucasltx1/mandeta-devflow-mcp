# mandeta-devflow-mcp
Servidor MCP remoto na Cloudflare evoluindo o devflow para orquestracao multiagente conectado a 1 repositorio GitHub com Vectorize, memoria compartilhada, handoffs, locks e redistribuicao de contexto/tarefas entre IAs.
Stack: TypeScript, Cloudflare Workers, Durable Objects, Cloudflare D1, Cloudflare Vectorize, Workers AI, Cloudflare Queues

## Comandos
- Rodar: npx wrangler dev
- Testes: npm test

## Estrutura
- src/: codigo da aplicacao
- tests/: testes
- docs/SPEC.md: especificacao (o que construir)
- docs/PLAN.md: plano gerado de tasks.json (nao editar a mao)
- tasks.json: estado das tarefas (fonte da verdade)

## Convencoes
- Usar TypeScript estrito e bindings gerados via wrangler types.
- Nunca versionar ou indexar arquivos .env, chaves, tokens ou segredos.
- Habilitar observability.enabled=true e observability.traces.enabled=true no wrangler.jsonc com logs JSON estruturados.
- Bloquear escrita direta de agentes na branch padrao do repositorio GitHub; sempre usar branch de trabalho + PR.
- Seguir exatamente os contratos de API e schema D1 definidos em docs/SPEC.md.

## Fluxo de trabalho (MCP devflow)
1. next_task(project="mandeta-devflow-mcp", agent="<seu agente>") devolve so a sua proxima tarefa
2. Implemente somente essa tarefa e rode a verificacao indicada
3. complete_task(...) com status COMPLETE, PARTIAL ou BLOCKED e relatorio curto
3a. Mudanca de codigo sempre em branch + PR. Revisor (outra IA) comenta no PR com a 1a linha `devflow-review: APPROVED <head-sha>` ou `devflow-review: CHANGES_REQUESTED <head-sha>` + motivo (head-sha = SHA completo do ultimo commit do PR: `gh pr view <n> --json headRefOid -q .headRefOid`). So o operador faz merge; o deploy e automatico e so ocorre com CI verde e aprovacao do head atual de cada PR desde o ultimo deploy (docs/SPEC.md "Fluxo de revisão e entrega").
3b. Mudanca que afete o Vectorize (chunker, embedding, metadados, dimensoes): blue/green com indice novo, nunca alterar o indice ativo no lugar.
4. Sem o MCP disponivel: leia docs/PLAN.md e docs/SPEC.md e siga a ordem do plano
