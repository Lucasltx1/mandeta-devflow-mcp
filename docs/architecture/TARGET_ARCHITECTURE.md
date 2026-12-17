# Arquitetura Alvo — Mandeta DevFlow V3

## Visão Geral
Plataforma cloud-native, always-on, agent/model/provider-agnostic, distribuída em 5 planos desacoplados, capaz de operar com desktops desligados e sem dependência de agentes proprietários.

```text
Browser / MCP remoto
        |
Control Plane (Cloudflare Workers, D1, DO, Queues, Vectorize, R2)
        |
Orchestration Plane (LangGraph OSS — Python / FastAPI + PostgreSQL)
        |
Execution Plane (Execution Gateway -> Hermes / OpenHands / OpenCode em Sandboxes Cloud)
        |
Inference Plane (Model Gateway -> LiteLLM -> vLLM / Ollama / Workers AI / APIs autorizadas)

Governance & Knowledge Plane (SuperAI, Vectorize, R2) — transversal a todos os planos
```

## Os 5 Planos
1. **Control Plane (Cloudflare):** Workers, `AgentCoordinatorDO` (leases e file locks atômicos), D1 (projetos, tarefas, registry, políticas), Queues e R2 (artefatos). É a fonte oficial de estado e permissões.
2. **Orchestration Plane (Cloud Python):** Serviço `orchestrator/` com **LangGraph OSS** + FastAPI + checkpoints persistentes em PostgreSQL. Controla grafos de desenvolvimento, evolução contínua e recuperação autônoma.
3. **Execution Plane:** **Execution Gateway** com contrato versionado (`start`, `status`, `heartbeat`, `checkpoint`, `cancel`, `resume`, `collect_artifacts`, conforme a SPEC; `cleanup` é proposta a decidir na tarefa 3) para adapters substituíveis (Hermes, OpenHands, OpenCode) em sandboxes não-root com rede allowlist.
4. **Inference Plane:** **Model Gateway** (LiteLLM / OpenAI-compatible) roteando para inferência cloud própria (vLLM ou Ollama), Workers AI ou APIs autorizadas, sob controle do Budget Controller.
5. **Governance & Knowledge Plane:** **SuperAI** (políticas de autonomia 0–6, orçamento, kill switch, auditoria) + D1/Vectorize (blue/green) + R2.
