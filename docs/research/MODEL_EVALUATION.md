# Avaliação de Modelos — DevFlow V3

| Família / Modelo | Uso Principal | Tool Calling | Contexto | Observações | Fonte Oficial |
|---|---|---|---|---|---|
| **Qwen Coder (2.5 / 3)** | Implementação e refatoração | Sim | 32k–128k | Forte custo-benefício em código; quantização Q4_K_M/FP8 | [Qwen](https://qwenlm.github.io/) |
| **DeepSeek (V3 / R1)** | Raciocínio, planejamento e código | Sim | 64k–128k | Excelente para planejamento e debugging complexo | [DeepSeek](https://github.com/deepseek-ai) |
| **Devstral** | Engenharia de software autônoma | Sim | 32k–128k | Otimizado para agentes de código (SWE-bench) | [Mistral AI](https://mistral.ai/) |
| **Gemma / Llama 3.1 8B** | Classificação rápida / Workers AI | Básico | 8k–128k | Baixo custo para triagem e fallback determinístico | [Cloudflare Workers AI](https://developers.cloudflare.com/workers-ai/models/) |
