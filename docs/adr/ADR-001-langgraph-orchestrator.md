# ADR-001: Adoção do LangGraph OSS como Motor de Orquestração

- **Status:** Aceito
- **Data:** 2026-12-16
- **Contexto:** O DevFlow V2 depende de clientes externos (Antigravity, Claude, Codex) para executar planejamento, implementação e revisão.
- **Decisão:** Adotar **LangGraph OSS** (Python/FastAPI) auto-hospedado em cloud, sem dependência obrigatória de LangSmith, Studio ou LangGraph Platform comerciais, mantendo o servidor MCP em TypeScript/Cloudflare como Control Plane.
- **Consequências:**
  - Permite grafos com ciclos, subgrafos, paralelismo, checkpoints persistentes (PostgreSQL) e `interrupt`/`resume` para aprovações críticas.
  - Evita reescrita do servidor MCP em Python.
