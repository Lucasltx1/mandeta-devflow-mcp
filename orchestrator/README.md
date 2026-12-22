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

O teste de persistência usa um PostgreSQL descartável em Docker, com porta local aleatória.

Para executar o serviço diretamente no Windows, use `python -m uvicorn app.main:app --loop app.main:selector_loop_factory` com o DSN configurado. O driver assíncrono usa um loop de seleção nessa plataforma. [Psycopg assíncrono](https://www.psycopg.org/psycopg3/docs/advanced/async.html)
