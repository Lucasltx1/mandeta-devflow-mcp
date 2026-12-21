# ADR-004: Semântica do kill switch da política V3

- **Status:** Aceito
- **Data:** 2026-12-21
- **Contexto:** `BudgetPolicySchema.killSwitchEnabled` (`src/contracts/v3.ts`) era um booleano sem significado documentado. O Agent Router já o tratava como "nada roteia" (`src/services/agent-router.ts`, método `route`), e a validação do V3 registrou a ambiguidade (`docs/REPORT.md`, risco 2). Este ADR fixa o significado sem mudar o comportamento nem a versão do contrato (`CONTRACT_VERSION = 3`).
- **Decisão:**
  - **Efeito:** com `killSwitchEnabled: true`, `AgentRouter.route` devolve `null` para qualquer pedido do projeto. A checagem vem logo depois da validação de permissão (um pedido fora da credencial continua sendo `forbidden`) e antes de autonomia, orçamento, agentes e circuitos. Novas tentativas, retries e fallbacks passam pelo router e também são recusados.
  - **Alcance:** o projeto inteiro (`BudgetPolicy.projectId`). Não existe kill switch por agente, provedor ou execução. Para tirar um único agente de circulação, use `AgentProfile.enabled`. Para isolar um provedor com falha, o circuit breaker já cuida disso.
  - **Permissão:** só o operador liga e desliga o kill switch. Credenciais de agente não alteram a política, nem do próprio projeto. A política ainda não é persistida (`docs/REPORT.md`, RF5): quando for, a escrita deve exigir credencial de operador e ficar registrada em auditoria.
  - **Execuções em andamento:** ligar o kill switch **não cancela** execuções já despachadas. Elas seguem até terminar, falhar ou ser canceladas pela operação `cancel` do Execution Gateway (`ExecutionGatewaySchemas.cancel`). Só a próxima chamada ao router é afetada, o que inclui o fallback de uma execução que falhar depois de o kill switch ser ligado.
  - **Resposta ao chamador:** dentro do router, o kill switch devolve o mesmo `null` de "nenhuma rota elegível". Superfícies externas (por exemplo a ferramenta MCP `route_agent`) devem consultar a política e responder com um motivo explícito, não com erro genérico.
- **Consequências:**
  - Desligar o kill switch volta a rotear imediatamente, sem precisar reiniciar nada.
  - Parar o trabalho já iniciado é uma ação separada (`cancel` por execução). Cancelar tudo automaticamente ao ligar o kill switch exigiria registrar as execuções ativas por projeto e é uma mudança futura, com ADR próprio.
  - Como o router não distingue o motivo do `null`, quem precisa do motivo lê `policy.killSwitchEnabled` antes de chamar `route`.
