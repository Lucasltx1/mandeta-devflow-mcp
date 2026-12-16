# ADR-003: Zero Local Dependency (Operação Integral na Nuvem)

- **Status:** Aceito
- **Data:** 2026-12-16
- **Contexto:** A plataforma não pode parar quando computadores pessoais são desligados, formatados ou trocados.
- **Decisão:** Nenhum componente essencial (Docker, Python, Node, agentes, MCPs, modelos, skills ou credenciais) pode depender de máquina local. Toda execução, inferência, armazenamento e painel web (SuperAI) opera integralmente na nuvem, provisionada via IaC (`infra/`).
- **Consequências:**
  - Dispositivos locais atuam apenas como interface (navegador ou cliente MCP remoto opcional).
  - Workers locais (ex.: Ollama via ponte) são estritamente opcionais e nunca fallback obrigatório.
