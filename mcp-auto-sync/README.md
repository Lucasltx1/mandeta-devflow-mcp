# mcp-auto-sync

CLI em Python e API FastAPI na nuvem para sincronizar regras de uso automático do MCP `devflow-cloud` entre **Antigravity**, **Claude Code** e **Codex** em múltiplos desktops.

## Comandos da CLI

```bash
# Configurar URL da API na nuvem (o token é solicitado em prompt oculto ou via MCP_AUTO_SYNC_TOKEN)
mcp-auto-sync login --url https://sua-api.example.com

# Baixar templates da nuvem para cache local sem alterar arquivos dos agentes
mcp-auto-sync pull --profile default

# Baixar templates da nuvem e aplicar nos arquivos locais (com backup .bak)
mcp-auto-sync sync --profile default

# Enviar template atualizado para a nuvem
mcp-auto-sync push --agent antigravity --file templates/antigravity.md

# Verificar conectividade, token e blocos sincronizados nos 3 agentes
mcp-auto-sync doctor
```

## Segurança
- As edições locais ocorrem apenas dentro dos marcadores `<!-- devflow-auto:start -->` e `<!-- devflow-auto:end -->`.
- Um backup `.bak` é criado antes de qualquer modificação.
