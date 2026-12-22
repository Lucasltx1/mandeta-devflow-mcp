# Orchestrator

O serviço exige `ORCHESTRATOR_DATABASE_URL` no ambiente de execução. Configure o DSN como segredo do serviço. Na inicialização, o checkpointer prepara o schema `orchestrator_checkpoints`; use um papel PostgreSQL com permissão para criar e atualizar as tabelas desse schema. Mantenha o schema fora dos schemas expostos pela Data API do Supabase.

Toda rota, exceto `GET /health`, exige `Authorization: Bearer <token>` com o valor de `ORCHESTRATOR_AUTH_TOKEN`. Configure o token como segredo do serviço, com pelo menos 32 caracteres e só os caracteres de token da RFC 6750 (`A-Z a-z 0-9 - . _ ~ + /`, com `=` apenas no fim), por exemplo `python -c "import secrets; print(secrets.token_urlsafe(32))"`. Sem esse token o serviço não sobe. O control plane envia o mesmo valor; para trocá-lo, atualize os dois lados.

No Supabase, use uma conexão direta ou o Supavisor em modo **session** (porta 5432). O setup usa um lock de sessão durante as migrações. Configure `sslmode=require` ou `sslmode=verify-full` com os certificados necessários. [Conectar ao PostgreSQL no Supabase](https://supabase.com/docs/guides/database/connecting-to-postgres)

Projetos Supabase gratuitos podem pausar após uma semana de inatividade. Se o banco estiver pausado, retome o projeto antes de iniciar o serviço. [Planos do Supabase](https://supabase.com/pricing)

O checkpointer guarda o histórico de cada thread. Com `ORCHESTRATOR_CHECKPOINT_RETENTION_DAYS` definida (de 1 a 3650), o serviço reduz ao checkpoint mais recente as threads sem atividade há mais dias do que isso, ao subir e depois a cada 6 horas. O `render.yaml` define 7. Sem a variável, nada é apagado e o serviço avisa no log; um valor vazio ou inválido impede o serviço de subir. A poda não pode ser desfeita: a thread continua utilizável com o mesmo estado, mas não é mais possível retomar um checkpoint anterior, e o que fica perde a referência ao anterior (`parent_checkpoint_id`). A poda roda em segundo plano, com uma conexão própria além das duas do pool, e só uma instância poda por vez.

A poda não limita tudo: o último checkpoint de cada thread nunca é apagado, uma thread com atividade constante guarda todo o histórico, e threads que usam `DeltaChannel` são ignoradas, com um erro no log. O mesmo vale se a collation do banco não ordenar os IDs dos checkpoints por data. O espaço liberado é reaproveitado pelo PostgreSQL, mas o tamanho do banco em disco não diminui sozinho.

Para rodar o verify com Docker disponível, use Python 3.12 ou superior e execute estes comandos a partir de `orchestrator/`:

```bash
python -m pip install ".[test]"
python -m pytest
```

Os testes de persistência, retenção e estado usam um PostgreSQL descartável em Docker, com porta local aleatória.

## Estado do banco e da retenção

`GET /status` exige o mesmo Bearer token do control plane e devolve `200`:

```json
{
  "database_size_bytes": 8192000,
  "checkpoint_schema_size_bytes": 196608,
  "retention": {
    "days": 7,
    "last_sweep": {
      "status": "succeeded",
      "started_at": "2026-12-22T14:00:00Z",
      "finished_at": "2026-12-22T14:00:01Z",
      "threads_pruned": 4,
      "thread_failures": 0,
      "error_code": null
    }
  }
}
```

`database_size_bytes` mede o banco inteiro e é o valor a comparar com o limite de armazenamento do Supabase.
`checkpoint_schema_size_bytes` mede o espaço do schema `orchestrator_checkpoints`, incluindo índices e TOAST.
O papel da aplicação precisa de `CONNECT` no banco atual para consultar o tamanho. [Funções de tamanho do PostgreSQL](https://www.postgresql.org/docs/17/functions-admin.html#FUNCTIONS-ADMIN-DBSIZE)

`days: null` indica retenção desligada. `last_sweep` contém a última tentativa concluída nesta instância,
com datas ISO 8601 em UTC. O valor é `null` até a primeira tentativa terminar desde a inicialização,
inclusive enquanto a primeira estiver em execução. O estado em memória é reiniciado a cada subida do processo.

- `succeeded` indica conclusão sem falhas, inclusive quando havia zero threads para podar.
- `partial_failure` indica conclusão com pelo menos uma thread podada e pelo menos uma falha por thread.
- `failed` indica que a tentativa foi interrompida ou que houve falhas por thread sem podas concluídas. Uma
  interrupção traz `error_code` igual a `sweep_failed` ou `sweep_timeout`. `threads_pruned` conta as podas
  confirmadas antes da interrupção e `thread_failures` conta os erros observados por thread.
- `skipped_locked` indica que a instância pulou a tentativa porque outra detinha o lock de retenção.

A consulta de tamanho permite uma requisição por vez, espera até 3 segundos por uma conexão do pool
e aplica um `statement_timeout` de 5 segundos restrito à transação. O prazo da operação no aplicativo é de 9 segundos.
A rota responde `503` com `{"error":"database_unavailable"}` se a consulta falhar ou exceder o prazo, e com
`{"error":"status_busy"}` se outra requisição já estiver consultando. `GET /health` continua público e
responde sem consultar o banco.

## Regenerar o lock de dependências

Depois de alterar as dependências de execução em `pyproject.toml`, execute em Bash,
a partir de `orchestrator/`, com `uv` 0.14.0. A cópia do lock fornece as versões
já fixadas ao resolvedor e mantém o cabeçalho manual no arquivo final.

```bash
(
  set -euo pipefail
  generated_lock="$(mktemp)"
  trap 'rm -f -- "$generated_lock"' EXIT
  tail -n +4 requirements.lock > "$generated_lock"
  echo 'pip==26.3.1' | uv --no-config pip compile pyproject.toml - \
    --universal --python-version 3.12 --only-binary :all: --generate-hashes \
    --no-sources --default-index https://pypi.org/simple --no-header -o "$generated_lock"
  { head -n 3 requirements.lock && cat "$generated_lock"; } > "$generated_lock.with-header"
  mv -- "$generated_lock.with-header" requirements.lock
)
git diff -- requirements.lock
```

O CI compara todo o corpo regenerado, incluindo hashes e comentários de origem,
antes de instalar as dependências do orchestrator. O `uv` reaproveita os hashes
das versões que continuam fixadas. A instalação com `pip --require-hashes`
valida os artefatos selecionados para o ambiente.

Para executar o serviço diretamente no Windows, use `python -m uvicorn app.main:app --loop app.main:selector_loop_factory` com o DSN configurado. O driver assíncrono usa um loop de seleção nessa plataforma. [Psycopg assíncrono](https://www.psycopg.org/psycopg3/docs/advanced/async.html)
