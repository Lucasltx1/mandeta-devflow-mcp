# Avaliação Tecnológica — DevFlow V3

| Tecnologia | Papel | Licença | Pontos Fortes | Limitações / Riscos | Decisão | Fonte Oficial |
|---|---|---|---|---|---|---|
| **LangGraph OSS** | Orquestrador de grafos inteligentes | MIT | Grafos cíclicos/condicionais, checkpoints persistentes (PostgreSQL), interrupt/resume, sem dependência comercial | Requer serviço Python separado do Worker TS | **Adotar (Obrigatório)** | [LangGraph Docs](https://docs.langchain.com/oss/python/langgraph/overview) / [GitHub](https://github.com/langchain-ai/langgraph) |
| **FastAPI** | API HTTP do serviço LangGraph | MIT | Alta performance, tipagem Pydantic, OpenAPI nativo | Requer container/VPS cloud | **Adotar** | [FastAPI](https://fastapi.tiangolo.com/) |
| **LiteLLM** | Model Gateway multiprovedor | MIT | Interface OpenAI-compatible unificada, fallback, controle de custo/tokens | Proxy adiciona latência mínima (~ms) | **Adotar** | [LiteLLM Docs](https://docs.litellm.ai/) |
| **OpenTofu** | Infrastructure as Code | MPL-2.0 | Open source, compatível com ecossistema Terraform, sem mudança de licença | Curva de estado remoto | **Adotar** | [OpenTofu](https://opentofu.org/) |
| **Cloudflare Workers / D1 / DO / Vectorize / R2** | Control Plane & Knowledge Plane | Comercial (Cloudflare) | Já em produção, baixa latência, atomicidade no DO | Limite de CPU/memória para processos pesados | **Preservar** | [Cloudflare Workers Docs](https://developers.cloudflare.com/workers/) |
