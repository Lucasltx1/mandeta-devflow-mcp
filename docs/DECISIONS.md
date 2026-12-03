# DECISIONS

## 2026-12-02 — Remover o painel web
- **Decisão (do operador):** o projeto passa a ser só o servidor MCP. Foram removidos o painel estático (`public/`, binding `ASSETS`), a API REST `/api/*` (incluindo `POST /api/command`) e o login do painel (GitHub OAuth, chave mestra e cookie de sessão).
- **Motivo:** o painel não servia ao fluxo desejado (fazer um pedido e ele seguir antigravity > codex > claude) e não permitia criar projetos; as IAs já usam Vectorize, D1, locks e GitHub direto pelo `/mcp`.
- **Mantido:** `/mcp` (Bearer `MCP_AUTH_TOKEN` ou Cloudflare Access), `/webhooks/github`, fila de indexação e Durable Object. A tool MCP `command` continua existindo.
- **Consequência:** os secrets `SESSION_SECRET`, `PANEL_MASTER_KEY` e `GITHUB_OAUTH_CLIENT_SECRET` foram apagados do Worker em 2026-12-02; o OAuth App do GitHub deixa de ser usado e deve ser excluído manualmente no GitHub.

## 2026-12-03 — Camadas de revisão, deploy automático e Vectorize blue/green
- **Decisão (do operador):** toda mudança no servidor passa por três camadas antes de produção: (1) CI (`tsc` + testes) no PR, (2) revisão por outra IA registrada como comentário `devflow-review: APPROVED|CHANGES_REQUESTED` no PR, (3) merge feito pelo operador. O deploy na Cloudflare passa a ser automático (GitHub Actions) no push em `main`.
- **Proteção do `main`:** sem branch protection (repo privado no plano Free). Fica por convenção + alerta: o workflow de deploy só publica se o commit vier de PR mergeado com aprovação de IA posterior ao último commit; caso contrário não publica e abre uma issue.
- **Banco vetorial:** mudanças que afetam o Vectorize (chunker, modelo de embedding, metadados, dimensões) usam blue/green: índice novo versionado, reindex completo, avaliação com consultas-ouro e troca do binding via PR revisado; o índice anterior fica para rollback.
- **Limites conhecidos:** (1) todos os agentes usam a mesma conta GitHub, então o gate não prova *quem* revisou; a separação implementador ≠ revisor é garantida no servidor MCP (tarefa 14), não no GitHub. (2) O gate e o `deploy.yml` executados são os do próprio commit enviado: quem faz push direto pode alterá-los no mesmo push; é controle por convenção, não bloqueio. (3) Merge por *rebase* pode ser bloqueado se o GitHub não associar os commits reescritos ao PR (falha fechada); prefira merge ou squash.
- **Revisão da tarefa 13 (2026-12-03):** veredito amarrado ao SHA do head do PR (data de commit é controlada por quem faz push), gate cobre todo o intervalo desde o último deploy, filtra PRs pela base `main` e só aceita autores OWNER/MEMBER/COLLABORATOR.
- **Exceção pontual (operador, 2026-12-03):** nas tarefas 13–15 o Claude implementa e revisa (revisor em contexto separado); não vale como regra para as próximas.

## 2026-12-03 — Exceção: Claude implementa e revisa as tarefas 13 a 15
- **Decisão (do operador):** só desta vez, nada vai para o Codex; o Claude implementa e revisa as tarefas 13, 14 e 15. Depois da 15, os revisores voltam a ser outra IA.
- **Consequência:** a camada 2 vira autorrevisão nessas tarefas; restam como controles independentes o CI e o merge do operador. Os vereditos no PR dizem `by claude (self-review, exceção 2026-12-03)`.
