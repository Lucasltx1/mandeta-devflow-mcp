# Avaliação Tecnológica — DevFlow V3

Data da pesquisa: 2026-12-16

## 1. Orquestrador de Grafos
| Tecnologia | Licença | Checkpoints Persistentes | Interrupt / Resume | Dependência Comercial | Decisão | Fonte Oficial |
|---|---|---|---|---|---|---|
| **LangGraph OSS** (`>=0.2`) | MIT | Sim (PostgreSQL / SQLite) | Nativo | Nenhuma (auto-hospedável) | **Adotar (Obrigatório)** — controle fino de ciclos, subgrafos e estado tipado | [LangGraph Docs](https://docs.langchain.com/oss/python/langgraph/overview) |
| **CrewAI** | MIT | Parcial | Limitado | Opcional (Enterprise) | **Descartado** — menos determinístico para grafos de engenharia e recuperação | [CrewAI Docs](https://docs.crewai.com/) |
| **Temporal** | MIT | Sim | Nativo | Opcional (Temporal Cloud) | **Descartado** — overhead operacional maior para grafos LLM | [Temporal Docs](https://docs.temporal.io/) |

## 2. API & Model Gateway
| Tecnologia | Papel | Licença | API OpenAI-Compatible | Fallback / Rate Limit | Decisão | Fonte Oficial |
|---|---|---|---|---|---|---|
| **FastAPI** (`>=0.115`) | API do Orchestrator | MIT | N/A | N/A | **Adotar** — tipagem Pydantic e alta performance | [FastAPI](https://fastapi.tiangolo.com/) |
| **LiteLLM** | Model Gateway | MIT | Sim | Nativo (cooldown, budget) | **Adotar** — unifica vLLM, Ollama, Workers AI e APIs | [LiteLLM Docs](https://docs.litellm.ai/) |
| **Proxy Custom (Hono/Express)** | Model Gateway | MIT | Manual | Manual | **Descartado** — retrabalho de contadores e retries | [Hono](https://hono.dev/) |

## 3. Serving de Inferência (vLLM vs. Ollama)
| Engine | Licença | Serving | Requisitos de GPU | API OpenAI-Compatible | Quando Usar | Fonte Oficial |
|---|---|---|---|---|---|---|
| **vLLM** | Apache-2.0 | Remoto / Produção (high-throughput) | GPU dedicada (VRAM >= 16–24 GB, PagedAttention) | Sim (`/v1/chat/completions`) | Inferência 24/7 em nuvem com múltiplos workers concorrentes | [vLLM Docs](https://docs.vllm.ai/) |
| **Ollama** | MIT | Local / Dev / Borda leve | CPU ou GPU (quantização GGUF) | Sim (`/v1/chat/completions`) | Desenvolvimento local e ponte `run_specialist_local` (`docs/SPEC.md`) | [Ollama](https://ollama.com/) |

## 4. Infrastructure as Code & Control Plane
| Tecnologia | Papel | Licença | Prós | Contras | Decisão | Fonte Oficial |
|---|---|---|---|---|---|---|
| **OpenTofu** | IaC Cloud | MPL-2.0 | Open source, compatível com Terraform | Estado remoto requer backend | **Adotar** | [OpenTofu](https://opentofu.org/) |
| **Terraform** | IaC Cloud | BSL 1.1 | Ecossistema amplo | Licença não open-source (BSL) | **Descartado** | [Terraform](https://www.terraform.io/) |
| **Cloudflare Workers / D1 / DO / Vectorize / R2** | Control Plane | Comercial | Já em produção, locks atômicos no DO | Sem processos Linux longos | **Preservar** | [Cloudflare Workers](https://developers.cloudflare.com/workers/) |
