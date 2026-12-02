# DECISIONS

## 2026-12-02 — Remover o painel web
- **Decisão (do operador):** o projeto passa a ser só o servidor MCP. Foram removidos o painel estático (`public/`, binding `ASSETS`), a API REST `/api/*` (incluindo `POST /api/command`) e o login do painel (GitHub OAuth, chave mestra e cookie de sessão).
- **Motivo:** o painel não servia ao fluxo desejado (fazer um pedido e ele seguir antigravity > codex > claude) e não permitia criar projetos; as IAs já usam Vectorize, D1, locks e GitHub direto pelo `/mcp`.
- **Mantido:** `/mcp` (Bearer `MCP_AUTH_TOKEN` ou Cloudflare Access), `/webhooks/github`, fila de indexação e Durable Object. A tool MCP `command` continua existindo.
- **Consequência:** os secrets `SESSION_SECRET`, `PANEL_MASTER_KEY` e `GITHUB_OAUTH_CLIENT_SECRET` foram apagados do Worker em 2026-12-02; o OAuth App do GitHub deixa de ser usado e deve ser excluído manualmente no GitHub.
