# Avaliação de Hospedagem Cloud — DevFlow V3

| Camada | Opção Avaliada | Prós | Contras | Decisão | Fonte Oficial |
|---|---|---|---|---|---|
| **Control Plane** | Cloudflare Workers + DO + D1 + Vectorize + R2 | Já operacional, escala zero, edge global | Sem processos Linux persistentes | **Manter** | [Cloudflare Workers](https://developers.cloudflare.com/workers/) |
| **Orchestrator (LangGraph) & Gateways** | VPS Linux (Docker Compose + OpenTofu) | Custo fixo previsível, suporte a PostgreSQL e containers | Requer gerenciamento de backups e firewall | **Adotar para fase inicial** | [OpenTofu](https://opentofu.org/) / [Docker Compose](https://docs.docker.com/compose/) |
| **Inferência 24/7** | Endpoints OpenAI-compatible + GPU sob demanda + Workers AI | Sem custo ocioso de GPU 24/7; fallback por orçamento | Latência variável em cold start sob demanda | **Híbrido sob demanda** | [Workers AI](https://developers.cloudflare.com/workers-ai/) |
