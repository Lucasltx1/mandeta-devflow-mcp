# Configuração de Roteamento V3 (`V3_ROUTING_CONFIG`)

O binding `V3_ROUTING_CONFIG` define as concessões de acesso por família de agente, as políticas de orçamento, o limite de orçamento e as estimativas usadas pelo roteamento V3 (`route_agent`) e pela coleta de artefatos (`collect_artifacts`).

A fonte da verdade do schema e das regras de acesso está em [`src/mcp/access.ts`](../src/mcp/access.ts) (`routingConfig`, `readRoutingConfig`, `resolveArtifactProject`, `resolveRoutingContext`) e [`src/contracts/v3.ts`](../src/contracts/v3.ts) (`BudgetPolicySchema`, `AgentProfileSchema`). Para o passo a passo completo de ativação e operação do V3 em produção, veja [`docs/V3_OPERATIONS.md`](V3_OPERATIONS.md).

## Estrutura

O objeto raiz é estrito (`z.strictObject`): qualquer campo extra não declarado invalida a configuração inteira.

```ts
{
  agentGrants: Record<agentId, {
    projectId: string,       // slug do projeto: /^[a-z0-9][a-z0-9-]{0,99}$/
    capabilities: string[]   // máx. 64 itens; cada item: /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/ (máx. 128 chars)
  }>,
  projects: Record<projectSlug, {
    capabilities: string[],  // mesmo formato e limite de capabilities
    policy: {
      maxAutonomyLevel: 0 | 1 | 2 | 3 | 4 | 5 | 6,
      maxTokensPerRun: number,        // inteiro >= 0
      maxCostUsdMicrosPerRun: number, // inteiro >= 0 (milionésimos de dólar; 0 = sem verba)
      killSwitchEnabled: boolean      // true impede novos roteamentos no projeto (ADR-004)
    },
    remainingBudget: {
      tokens: number,        // inteiro >= 0
      costUsdMicros: number  // inteiro >= 0 (milionésimos de dólar; 0 = sem verba)
    },
    estimates: Array<{
      agentId: string,       // /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/ (máx. 128 chars)
      tokens: number,        // inteiro >= 0
      costUsdMicros: number, // inteiro >= 0
      latencyMs: number      // inteiro >= 0
    }>                       // máx. MAX_DISCOVERY_LIMIT (200) itens
  }>
}
```

### Detalhes dos campos

- **`agentGrants`**: mapeia o identificador da família de agente (`agentId`) para o projeto (`projectId`) e as capacidades (`capabilities`) concedidas a ela.
- **`projects`**: mapeia o slug do projeto (`projectSlug`) para sua configuração de roteamento.
- **`policy`**: corresponde ao `BudgetPolicySchema` sem `version` e `projectId`, que são preenchidos automaticamente pelo servidor (`CONTRACT_VERSION = 3` e o `projectId` resolvido). Não inclua `version` nem `projectId` dentro de `policy`.
- **`remainingBudget`**: é o **limite total** do projeto, apesar do nome. O servidor desconta dele o que os runs V3 reservaram ou gastaram (`v3_budget_runs`, ver [ADR-005](adr/ADR-005-authoritative-budget.md)). O limite não se renova por dia ou mês. Para liberar mais orçamento, aumente o valor; reduzi-lo abaixo do que já foi gasto deixa o saldo em zero.
- **Unidades de custo**: `maxCostUsdMicrosPerRun` e `costUsdMicros` são inteiros em **milionésimos de dólar** (`costUsdMicros`). Zero (`0`) significa sem verba.
- **Kill switch**: `killSwitchEnabled: true` impede novos roteamentos para o projeto inteiro (`AgentRouter.route` retorna `null`), sem abortar execuções já iniciadas (ver [ADR-004](adr/ADR-004-kill-switch.md)).

## Quem usa

- **`route_agent`**: lê `V3_ROUTING_CONFIG` sempre (tanto para credenciais de agente quanto para credenciais de operador) e escolhe a rota pelo saldo real do projeto. Sem saldo para a estimativa, responde `no_route`.
- **`collect_artifacts`**: lê `V3_ROUTING_CONFIG` (`agentGrants`) apenas quando a chamada usa credencial de agente. Credenciais de operador informam `project_slug` diretamente e não leem `V3_ROUTING_CONFIG`.

- **`start_run`, `run_status` e `cancel_run`**: `start_run` lê sempre a configuração e exige a capacidade `text-generation` na concessão e no projeto, uma estimativa para o agente e uma política que cubra a reserva do modelo do agente: 52.160 tokens e, por run, 1.276 milionésimos de dólar no `granite-4.0-h-micro` ou 6.036 no `gemma-4-26b-a4b-it`. Abaixo disso, recusa com `policy_below_reservation`. As outras duas a leem apenas para credenciais de agente.

## Regras de acesso e erros

1. **Configuração ausente ou inválida**:
   - O cliente MCP recebe o código **`not_configured`** (`"not_configured: a required secret or variable is missing on the server"` via `toolError` em `src/mcp/server.ts`), tanto quando a variável está ausente quanto quando está presente com JSON ou schema inválido.
   - Internamente, `readRoutingConfig` lança `ConfigError` com as mensagens `"V3_ROUTING_CONFIG must be valid JSON"` (JSON malformado) ou `"V3_ROUTING_CONFIG is missing or invalid"` (ausente ou falha no schema estrito), que não são expostas ao cliente MCP.
2. **Escopo de projeto por família de agente**:
   - Uma credencial de agente só acessa o `projectId` definido na sua entrada em `agentGrants`.
   - Sem concessão em `agentGrants` para a família, ou se `requestedProject` for diferente do `grant.projectId`: lança `ServiceError` com código **`forbidden`** (`"Routing is outside this credential's project scope"` no `route_agent`, ou `"Artifacts and runs are outside this credential's project scope"` no `collect_artifacts`).
3. **Capacidades efetivas**:
   - As capacidades efetivas são a **interseção** entre `grant.capabilities` e `projects[projectId].capabilities`.
   - Se alguma capacidade requerida não estiver em `grant.capabilities`: lança `ServiceError` com código **`forbidden`** (`"Routing capability is outside this credential's scope"`).
   - Se alguma capacidade requerida não estiver nas capacidades permitidas do projeto: lança `ServiceError` com código **`forbidden`** (`"Routing capability is outside the project's configured scope"`).
4. **Projeto sem política configurada**:
   - Se `projects[projectId]` não existir: lança `ServiceError` com código **`not_found`** (`"No routing policy configured for this project"`).
5. **Operador sem `project_slug`**:
   - Credencial de operador sem `project_slug` informado: lança `ServiceError` com código **`invalid_input`** (`"project_slug is required for operator routing"` ou `"project_slug is required for operator artifact collection"`).

## Como configurar

A variável `V3_ROUTING_CONFIG` aceita tanto **texto JSON** quanto um **objeto** já parseado no ambiente. Ela não contém segredos, mas define permissões de acesso por família e projeto.

- **Produção (Cloudflare Worker)**:
  - A configuração fica em `vars` no `wrangler.jsonc`, e cada mudança de permissão ou de orçamento passa por PR. O repositório é público: não inclua nada confidencial.
  - Não crie também um segredo ou uma variável no painel com este nome. O deploy (`.github/workflows/deploy.yml`) publica o que está no `wrangler.jsonc`.
  - `tests/v3-runs.test.ts` confere os valores publicados contra o custo máximo de um run. Ao mudar o orçamento, atualize o teste.
- **Localmente (desenvolvimento / `wrangler dev`)**:
  - Seguindo o padrão do `wrangler.jsonc`, adicione `V3_ROUTING_CONFIG='<json>'` no arquivo `.dev.vars` (que não é versionado).

## Exemplo completo

Exemplo com nomes fictícios e sem segredos:

```json
{
  "agentGrants": {
    "antigravity": {
      "projectId": "projeto-exemplo",
      "capabilities": ["ui", "docs"]
    },
    "claude": {
      "projectId": "projeto-exemplo",
      "capabilities": ["backend", "tests", "review"]
    }
  },
  "projects": {
    "projeto-exemplo": {
      "capabilities": ["ui", "docs", "backend", "tests", "review"],
      "policy": {
        "maxAutonomyLevel": 3,
        "maxTokensPerRun": 100000,
        "maxCostUsdMicrosPerRun": 500000,
        "killSwitchEnabled": false
      },
      "remainingBudget": {
        "tokens": 1000000,
        "costUsdMicros": 5000000
      },
      "estimates": [
        {
          "agentId": "antigravity",
          "tokens": 20000,
          "costUsdMicros": 50000,
          "latencyMs": 1200
        },
        {
          "agentId": "claude",
          "tokens": 45000,
          "costUsdMicros": 180000,
          "latencyMs": 2500
        }
      ]
    }
  }
}
```
