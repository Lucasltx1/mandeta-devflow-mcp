# Relatório de validação final: mcp-auto-sync

- **Data:** 2026-12-15
- **Base validada:** `main` em `f634728` (inclui as tarefas #1 a #7)
- **Validador:** claude (tarefa devflow-cloud #8)
- **Resultado:** suíte verde, mas a validação **não fecha sem ressalvas**: RF01, RF03, RNF01 e RNF02 estão **parciais** e há dois riscos de segurança médios/altos (Bearer por HTTP remoto após o `login` e escrita global de templates por qualquer token). Detalhes nas seções 2 e 3.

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
| **RF01** Perfis e templates na nuvem para antigravity, claude e codex, com diretiva de uso automático e criação de projeto inexistente | **Parcial** | Armazenamento atendido: `api/schema.sql` + `api/models.py` (profiles, agent_templates, api_tokens); `GET`/`PUT` em `api/routes/templates.py`; os 3 `templates/*.md` trazem a diretiva de uso automático com o `agent` da família. **Mas** a SPEC pede criação **automática** de projeto inexistente, e só `templates/antigravity.md:5` manda chamar `create_project`. `templates/claude.md:5` permite "coordene a criação do projeto ou solicite o `create_project`" e `templates/codex.md:5` diz "garanta que o projeto seja criado", sem exigir que o próprio agente o crie. Testado em PostgreSQL 19; **Supabase hospedado não foi testado**. |
| **RF02** Autenticação por Bearer Token pessoal | Atendido | `api/auth.py`: SHA-256 do token comparado pelo índice único, revogados recusados, 401 sem detalhes, 503 se o banco falhar. Testes: `test_api.py` (vetores SHA-256 fixos, token desconhecido e revogado em GET e PUT). |
| **RF03** CLI `login`, `pull`, `sync`, `doctor` | **Parcial** | `login`, `pull` e `sync` funcionam (`test_cli.py`), com as ressalvas de RNF01/RNF02 e de transporte abaixo. O `doctor` valida conectividade (`/health`), token e presença dos arquivos de regras dos 3 agentes (inclusive lock e bloco ausente), mas **não verifica se o MCP `devflow-cloud` está configurado** em cada agente, como a SPEC pede. Além disso, sai com exit 0 mesmo com checagens em FAIL. |
| **RF04** Criar/atualizar templates via `push` ou API | Atendido | `PUT /v1/profiles/{name}/templates/{agent_family}` cria o perfil na primeira escrita e grava nova versão ativa (uma única ativa, testado com 16 escritas concorrentes); `push` envia `{"content_md"}`. |
| **Endpoints** `GET /health`, `GET .../templates`, `PUT .../templates/{agent_family}` | Atendido | `api/main.py`, `api/routes/templates.py`; formatos testados em `test_api.py`. |
| **Modelo de dados** | Atendido | DDL do ORM confere com `schema.sql` (revisão da #2); só o hash do token é armazenado. |
| **RNF01** Nada fora do bloco delimitado é sobrescrito | **Parcial** | Atendido no injetor (`cli/injector.py`; testes de bytes fora do bloco, BOM/CRLF, idempotência e marcadores malformados recusados sem escrita). **Mas** `pull` e `sync` gravam o cache antes da injeção com `write_text` simples (`cli/config.py:77`, chamado em `cli/main.py:89`), que segue links: um link no cache apontando para um arquivo de regras faz esse arquivo ser sobrescrito por inteiro pelo template. Reproduzido nesta validação com um hardlink em `cache/default/claude.md` para um `CLAUDE.md` de teste: o conteúdo pessoal foi trocado por `TEMPLATE\n`. Requer que alguém com acesso ao usuário plante o link. |
| **RNF02** Backup `.bak` antes de modificar | **Parcial** | No injetor, o `.bak` é gravado (0600, atômico) antes do replace e é testado byte a byte; arquivo novo não gera `.bak`. **Mas** a escrita do cache pelo link acima altera o arquivo de regras **sem** `.bak`. Além disso, **não há teste** que force falha na gravação do backup e prove que o original fica intacto: essa garantia vem da leitura do código e da revisão da #5. |
| **RNF03** Zero segredos no repositório | Atendido | Varredura dos arquivos versionados sem tokens, chaves ou URLs com senha; `.env.example` só com `DATABASE_URL` vazia; `.env` coberto pelo `.gitignore`. O token de teste em `test_cli.py` é fictício. |
| **Risco:** caminhos diferentes entre SOs | Mitigado | `cli/paths.py` aceita override por agente e por `windows`/`macos`/`linux`/`default` em `config.json`; testado. |
| **Risco:** atrito em tarefas triviais | Mitigado em parte | Os templates restringem a regra a "tarefas de código" (e revisão/testes/interface), mas não excluem explicitamente perguntas simples. |

## 3. Segurança (tokens e backups)

**Tokens**

- Servidor: só `token_hash` (SHA-256) é armazenado; o token nunca é logado. Falhas de banco no lookup logam só o tipo do erro (o hash não aparece). Respostas 401/422/500 não ecoam valores enviados.
- Cliente: `login` lê o token por prompt oculto ou `MCP_AUTO_SYNC_TOKEN`; `config.json` é gravado de forma atômica com 0600.
- **Médio — transporte:** a exigência de HTTPS (`http://` só para `localhost`/`127.0.0.1`) existe **apenas no `login`** (`cli/main.py:53`). O `api_url` não é revalidado ao carregar o `config.json`; se ele for alterado depois para `http://` remoto, `pull`, `sync`, `push` e `doctor` enviam o Bearer sem TLS.
- **Médio/alto — autorização:** qualquer token válido lê e **escreve** todos os perfis (a SPEC não define dono por perfil). Como os templates viram instruções nos arquivos `CLAUDE.md`, `AGENTS.md` e `GEMINI.md` de quem faz `sync`, quem tem um token consegue injetar instruções nos agentes de todos os usuários daquele perfil. Mitigação hoje: emitir tokens só para quem pode administrar os templates.
- Riscos baixos abertos:
  - No Windows, 0600 não restringe a ACL; o arquivo fica protegido só pelo perfil do usuário.
  - O token fica em texto puro no `config.json` (não usa o cofre do SO).
  - A opção `--token` ainda aceita o valor visível na linha de comando (fica no histórico do shell), embora o README não a mostre.
  - Sem rate limiting na API; fica para o deploy.

**Backups e escrita local**

- `.bak` com 0600, gravado de forma atômica antes do replace; arquivos de agente que sejam symlink, hardlink ou junction são recusados; lock por arquivo impede sync concorrente.
- Riscos baixos abertos:
  - O `.bak` guarda só a versão imediatamente anterior.
  - Um lock que sobra após o processo morrer bloqueia o `sync` até remoção manual; o `doctor` mostra LOCKED.
  - O cache do `pull` é gravado sem escrita atômica e seguindo links (ver RNF01/RNF02; o conteúdo em si são templates, sem segredos).
  - Arquivos novos usam hardlink na criação; em sistemas sem hardlink (FAT/exFAT, alguns compartilhamentos) a criação falha com mensagem de erro.

**Dependências:** `pip-audit` não foi executado nesta validação (não está instalado no ambiente). A última auditoria registrada é a da tarefa #1.

## 4. Pendências recomendadas

Em ordem de prioridade:

1. **Cache sem seguir links (RNF01/RNF02):** gravar o cache com staging + replace atômico, recusando symlink e hardlink como o injetor faz, ou injetar direto da resposta sem passar pelo cache. Incluir teste de regressão com link plantado.
2. **Transporte (segurança):** revalidar `api_url` (mesma regra do `login`) ao carregar a configuração em todos os comandos, com teste.
3. **Autorização (segurança):** decidir o modelo de dono por perfil (ou papel de escrita separado do de leitura) e aplicar no `PUT`; até lá, emitir tokens só para administradores de templates.
4. **RF03 / doctor:** verificar a presença do servidor MCP `devflow-cloud` na configuração de cada agente e sair com código diferente de 0 quando houver FAIL.
5. **Testes de falha do backup:** forçar erro na gravação do `.bak` e no replace e provar que o arquivo original fica intacto.
6. **RF01 / templates:** alinhar `templates/claude.md` e `templates/codex.md` ao `antigravity.md`, instruindo o agente a criar o projeto com `create_project` quando o repositório não existir no `devflow-cloud`.
7. **CI:** adicionar um job que rode `pytest` em `mcp-auto-sync` (com e sem PostgreSQL descartável).
8. **CLI:** remover ou desencorajar `--token` visível; corrigir a mensagem de erro do `sync` que pode citar o caminho do agente anterior; tratar `RuntimeError` de `read_block` no `doctor`.
9. **Deploy:** validar o schema e a API num Supabase real; definir rate limiting.
