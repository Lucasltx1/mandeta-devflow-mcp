# Relatório de validação final: mcp-auto-sync

- **Data:** 2026-12-15
- **Base validada:** `main` em `f634728` (inclui as tarefas #1 a #7)
- **Validador:** claude (tarefa devflow-cloud #8)
- **Resultado:** suíte verde e requisitos atendidos, com **uma lacuna funcional no RF03** (o `doctor` não verifica a configuração do MCP `devflow-cloud`) e pontos baixos listados abaixo.

## 1. Suíte de testes

Comando da tarefa: `cd mcp-auto-sync; pytest`.

| Ambiente | Resultado |
|---|---|
| Sem banco (padrão), FastAPI 0.168 / Starlette 1.10, Python 3.15 | 85 passed, 9 skipped |
| Com PostgreSQL 19 descartável (`MCP_AUTO_SYNC_TEST_DATABASE_URL`, banco `autosync_test`) | 92 passed, 2 skipped |
| Piso de versões FastAPI 0.115.0 / Starlette 0.38.6 (`test_api.py` + `test_injector.py`, sem Typer) | 56 passed, 8 skipped |

Pulos esperados: 7 testes de PostgreSQL sem a variável de banco; 1 teste de symlink (o Windows exige privilégio para criar symlink); 1 teste de permissão 0600 que só roda em POSIX.

Outras verificações:

- `api/schema.sql` aplicado com `psql -v ON_ERROR_STOP=1` num banco vazio: exit 0.
- Ponto de entrada `mcp-auto-sync --help` e `python -m cli.main --help`: exit 0, com os comandos `login`, `pull`, `sync`, `push` e `doctor`.
- A proteção dos testes de banco recusa qualquer banco cujo `current_database()` não termine em `_test`, inclusive quando a URL tenta desviar com `?dbname=` (verificado na #7 contra um banco real com outro nome, que ficou intacto).

**Limite:** o CI do repositório não executa esta suíte (nenhum workflow referencia `mcp-auto-sync` ou `pytest`). Hoje ela só roda localmente.

## 2. Requisitos da SPEC

| Requisito | Situação | Evidência |
|---|---|---|
| **RF01** Perfis e templates na nuvem para antigravity, claude e codex, com diretiva de uso automático e criação de projeto inexistente | Atendido | `api/schema.sql` + `api/models.py` (profiles, agent_templates, api_tokens); `GET`/`PUT` em `api/routes/templates.py`; `templates/*.md` trazem a regra de uso automático com o `agent` da família e a regra de projeto inexistente. Testado em PostgreSQL 19; **Supabase hospedado não foi testado**. |
| **RF02** Autenticação por Bearer Token pessoal | Atendido | `api/auth.py`: SHA-256 do token comparado pelo índice único, revogados recusados, 401 sem detalhes, 503 se o banco falhar. Testes: `test_api.py` (vetores SHA-256 fixos, token desconhecido e revogado em GET e PUT). |
| **RF03** CLI `login`, `pull`, `sync`, `doctor` | **Parcial** | `login`, `pull` e `sync` atendidos (`test_cli.py`). O `doctor` valida conectividade (`/health`), token e presença dos arquivos de regras dos 3 agentes (inclusive lock e bloco ausente), mas **não verifica se o MCP `devflow-cloud` está configurado** em cada agente, como a SPEC pede. Além disso, sai com exit 0 mesmo com checagens em FAIL. |
| **RF04** Criar/atualizar templates via `push` ou API | Atendido | `PUT /v1/profiles/{name}/templates/{agent_family}` cria o perfil na primeira escrita e grava nova versão ativa (uma única ativa, testado com 16 escritas concorrentes); `push` envia `{"content_md"}`. |
| **Endpoints** `GET /health`, `GET .../templates`, `PUT .../templates/{agent_family}` | Atendido | `api/main.py`, `api/routes/templates.py`; formatos testados em `test_api.py`. |
| **Modelo de dados** | Atendido | DDL do ORM confere com `schema.sql` (revisão da #2); só o hash do token é armazenado. |
| **RNF01** Nada fora do bloco delimitado é sobrescrito | Atendido | `cli/injector.py`; testes de bytes fora do bloco, BOM/CRLF, idempotência e marcadores malformados recusados sem escrita. |
| **RNF02** Backup `.bak` antes de modificar | Atendido | O `.bak` é gravado (0600, atômico) antes do replace; falha no backup impede a alteração. Testado byte a byte. Arquivo novo não gera `.bak` (não há o que preservar). |
| **RNF03** Zero segredos no repositório | Atendido | Varredura dos arquivos versionados sem tokens, chaves ou URLs com senha; `.env.example` só com `DATABASE_URL` vazia; `.env` coberto pelo `.gitignore`. O token de teste em `test_cli.py` é fictício. |
| **Risco:** caminhos diferentes entre SOs | Mitigado | `cli/paths.py` aceita override por agente e por `windows`/`macos`/`linux`/`default` em `config.json`; testado. |
| **Risco:** atrito em tarefas triviais | Mitigado em parte | Os templates restringem a regra a "tarefas de código" (e revisão/testes/interface), mas não excluem explicitamente perguntas simples. |

## 3. Segurança (tokens e backups)

**Tokens**

- Servidor: só `token_hash` (SHA-256) é armazenado; o token nunca é logado. Falhas de banco no lookup logam só o tipo do erro (o hash não aparece). Respostas 401/422/500 não ecoam valores enviados.
- Cliente: `login` lê o token por prompt oculto ou `MCP_AUTO_SYNC_TOKEN`; `config.json` é gravado de forma atômica com 0600. `http://` só é aceito para `localhost`/`127.0.0.1`.
- Riscos baixos abertos:
  - No Windows, 0600 não restringe a ACL; o arquivo fica protegido só pelo perfil do usuário.
  - O token fica em texto puro no `config.json` (não usa o cofre do SO).
  - A opção `--token` ainda aceita o valor visível na linha de comando (fica no histórico do shell), embora o README não a mostre.
  - Autorização: qualquer token válido lê e escreve todos os perfis (a SPEC não define dono por perfil).
  - Sem rate limiting na API; fica para o deploy.

**Backups e escrita local**

- `.bak` com 0600, gravado de forma atômica antes do replace; arquivos de agente que sejam symlink, hardlink ou junction são recusados; lock por arquivo impede sync concorrente.
- Riscos baixos abertos:
  - O `.bak` guarda só a versão imediatamente anterior.
  - Um lock que sobra após o processo morrer bloqueia o `sync` até remoção manual; o `doctor` mostra LOCKED.
  - O cache do `pull` é gravado sem escrita atômica (contém só templates, sem segredos).
  - Arquivos novos usam hardlink na criação; em sistemas sem hardlink (FAT/exFAT, alguns compartilhamentos) a criação falha com mensagem de erro.

**Dependências:** `pip-audit` não foi executado nesta validação (não está instalado no ambiente). A última auditoria registrada é a da tarefa #1.

## 4. Pendências recomendadas

1. **RF03 / doctor:** verificar a presença do servidor MCP `devflow-cloud` na configuração de cada agente e sair com código diferente de 0 quando houver FAIL.
2. **CI:** adicionar um job que rode `pytest` em `mcp-auto-sync` (com e sem PostgreSQL descartável).
3. **CLI:** remover ou desencorajar `--token` visível; corrigir a mensagem de erro do `sync` que pode citar o caminho do agente anterior; tratar `RuntimeError` de `read_block` no `doctor`.
4. **Deploy:** validar o schema e a API num Supabase real; definir rate limiting e, se necessário, dono por perfil.
