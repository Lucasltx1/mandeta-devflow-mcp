# Orchestrator

O serviço exige `ORCHESTRATOR_DATABASE_URL` no ambiente de execução. Configure o DSN como segredo do serviço. Na inicialização, o checkpointer prepara o schema `orchestrator_checkpoints`; use um papel PostgreSQL com permissão para criar e atualizar as tabelas desse schema. Mantenha o schema fora dos schemas expostos pela Data API do Supabase.

Toda rota, exceto `GET /health`, exige `Authorization: Bearer <token>` com o valor de `ORCHESTRATOR_AUTH_TOKEN`. Configure o token como segredo do serviço, com pelo menos 32 caracteres e só os caracteres de token da RFC 6750 (`A-Z a-z 0-9 - . _ ~ + /`, com `=` apenas no fim), por exemplo `python -c "import secrets; print(secrets.token_urlsafe(32))"`. Sem esse token o serviço não sobe. O control plane envia o mesmo valor; para trocá-lo, atualize os dois lados.

No Supabase, use uma conexão direta ou o Supavisor em modo **session** (porta 5432). O setup usa um lock de sessão durante as migrações. Configure `sslmode=require` ou `sslmode=verify-full` com os certificados necessários. [Conectar ao PostgreSQL no Supabase](https://supabase.com/docs/guides/database/connecting-to-postgres)

Projetos Supabase gratuitos podem pausar após uma semana de inatividade. Se o banco estiver pausado, retome o projeto antes de iniciar o serviço. O checkpointer guarda histórico por thread. Defina uma política de retenção antes de habilitar execuções em produção para limitar o crescimento desse histórico. [Planos do Supabase](https://supabase.com/pricing)

Para rodar o verify com Docker disponível, use Python 3.12 ou superior e execute estes comandos a partir de `orchestrator/`:

```bash
python -m pip install ".[test]"
python -m pytest
```

O teste de persistência usa um PostgreSQL descartável em Docker, com porta local aleatória.

Para executar o serviço diretamente no Windows, use `python -m uvicorn app.main:app --loop app.main:selector_loop_factory` com o DSN configurado. O driver assíncrono usa um loop de seleção nessa plataforma. [Psycopg assíncrono](https://www.psycopg.org/psycopg3/docs/advanced/async.html)
