# Avaliação de Hospedagem Cloud — DevFlow V3

Data da pesquisa: 2026-12-16

## 1. Control Plane
| Opção | Custo | Escala | Limitações | Decisão | Fonte Oficial |
|---|---|---|---|---|---|
| **Cloudflare Workers + DO + D1 + Vectorize + R2** | Pay-per-use / Free tier | Automática (Edge) | Sem processos Linux persistentes | **Manter** — já em produção | [Cloudflare Workers](https://developers.cloudflare.com/workers/) |
| **ECS / Kubernetes gerenciado** | Alto (fixo + control plane) | Complexa | Overengineering para o porte atual | **Descartado** | — |

## 2. Orchestrator (LangGraph) & Execution Gateways
| Opção | Custo Previsível | Isolamento / Docker | Manutenção | Decisão | Fonte Oficial |
|---|---|---|---|---|---|
| **VPS Linux (Docker Compose + OpenTofu)** | Sim (fixo mensal) | Completo (containers não-root) | Média (backups + firewall via IaC) | **Adotar na fase inicial** | [OpenTofu](https://opentofu.org/) / [Docker Compose](https://docs.docker.com/compose/) |
| **PaaS Gerenciado (Fly.io / Railway)** | Variável por uso | Bom, mas menos controle de sandbox | Baixa | **Alternativa secundária** | [Fly.io](https://fly.io/docs/) |
| **Cloudflare Containers** | Pay-per-use | Integrado ao Worker | Baixa | **Avaliar após GA** | [Cloudflare Containers](https://developers.cloudflare.com/containers/) |

## 3. Inferência 24/7 (vLLM / Ollama / APIs)
| Opção | Latência | Custo | Quando Usar | Fonte Oficial |
|---|---|---|---|---|
| **vLLM em GPU sob demanda + Workers AI** | Baixa–Média | Pago por uso (sem GPU ociosa 24/7) | Produção 24/7 com Budget Controller | [vLLM Docs](https://docs.vllm.ai/) / [Workers AI](https://developers.cloudflare.com/workers-ai/) |
| **Ollama local** | Muito baixa | Zero (hardware próprio) | Apenas opcional para dev/ponte local | [Ollama](https://ollama.com/) |
