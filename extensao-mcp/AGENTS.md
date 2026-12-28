# extensao-mcp
Roteador automático de tarefas para o ecossistema MCP (devflow-cloud) na nuvem da Cloudflare (Workers + D1 + KV), distribuindo trabalho entre agentes principais e externos (ex: GitHub Copilot) por especialidade, complexidade e cota, com revisão cruzada obrigatória.
Stack: TypeScript, Cloudflare Workers (wrangler), Cloudflare D1, Cloudflare KV, HTML/CSS/JS vanilla

## Comandos
- Rodar: npx wrangler dev
- Testes: npm test (filtro opcional por nome de arquivo: npm test -- router)
- Tipos: npm run typecheck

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
3. complete_task(...) com relatorio curto e status COMPLETE, PARTIAL ou BLOCKED. No devflow-cloud os status sao outros: REVIEW (ha PR ou revisao exigida), COMPLETE (sem revisao exigida) ou BLOCKED; PARTIAL nao existe la
4. Sem o MCP disponivel: leia docs/PLAN.md e docs/SPEC.md e siga a ordem do plano

## Publicacao (repositorio de destino)
- Este checkout nao tem remoto. O codigo publicado fica em Lucasltx1/mandeta-devflow-mcp, na subpasta extensao-mcp/, como Worker separado.
- Trabalhe e faca commit aqui, numa branch de trabalho. Nao crie repositorio novo nem remoto.
- Para publicar, no checkout do mandeta-devflow-mcp, numa branch criada a partir da main:
  git subtree pull --prefix=extensao-mcp ../extensao-mcp <branch-daqui>
  Depois faca push dessa branch e abra o PR la; o CI roda o job verify-extensao-mcp.
- Ao registrar a tarefa, cite o link do PR do mandeta-devflow-mcp. Falta de PR proprio deste checkout nao e motivo de PARTIAL.
