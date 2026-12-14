# GitHub Copilot no DevFlow Cloud

O GitHub Copilot CLI usa o MCP remoto como a família `copilot`. A configuração de sessão habilita as operações de trabalho e entrega. A revisão fica com uma família `heavy` independente.

## Ativação pelo operador

1. Cadastre o perfil pelo MCP com `configure_agent_profile`. Um perfil novo começa em `probation`. Mantenha o roteamento automático desligado durante o piloto.

   ```json
   {
     "agent_id": "copilot",
     "display_name": "GitHub Copilot CLI",
     "capabilities": ["build", "test"],
     "routing_enabled": false
   }
   ```

2. No Worker do DevFlow Cloud, adicione a família `copilot` ao segredo `MCP_AGENT_TOKENS`, preservando as demais entradas. Use uma credencial própria com pelo menos 32 caracteres, distinta das demais. Injete essa credencial no processo do Copilot CLI como `DEVFLOW_COPILOT_TOKEN` pelo gerenciador de segredos. Use a conta autorizada do GitHub na sessão do Copilot CLI.
3. No checkout do DevFlow, rode `npm ci` e execute a checagem abaixo. Ela confirma a identidade da conexão e o catálogo de ferramentas sem assumir uma tarefa. Requer a versão do Worker que inclui `connection_identity`.

   ```shell
   node cloud-agents/copilot/smoke.mjs
   ```

## Sessão do Copilot CLI

Abra a sessão a partir da raiz do checkout. A configuração vale para essa sessão e referencia a credencial por variável de ambiente.

```shell
copilot --additional-mcp-config=@cloud-agents/copilot/mcp-config.json
```

Não use `--secret-env-vars=DEVFLOW_COPILOT_TOKEN`. No Copilot CLI, essa opção também apaga a variável antes de o cabeçalho `Authorization` ser montado, e o servidor fica em `needs-auth`. Sem ela, os comandos de shell que a sessão executar conseguem ler a credencial. Por isso use a credencial da família `copilot`, que não tem ferramentas de operador e, em `probation`, não revisa tarefas.

Um terminal herda as variáveis do processo que o abriu. Se `DEVFLOW_COPILOT_TOKEN` foi definida depois que o terminal ou o editor foi aberto, a sessão não a recebe, e `/mcp` mostra `needs-auth`. Reinicie o terminal ou carregue a variável na sessão atual antes de abrir o Copilot.

No Copilot CLI, peça para chamar `connection_identity` no servidor `devflow-cloud`. O resultado esperado contém `mode: agent` e `agent: copilot`. Depois peça `project_status` com o slug do piloto. Confira as chamadas da ferramenta na sessão.

Para validar a entrega, atribua uma tarefa `light` ao Copilot em um projeto de teste. A ordem esperada é:

1. `claim_task` e `get_context_pack` com `agent: copilot`. Use `heartbeat_task` durante trabalho longo e `acquire_file_lock` para arquivos compartilhados.
2. Faça a alteração na branch `copilot/<projeto>-<seq>` da tarefa (por exemplo `copilot/copilot-pilot-1`), rode o `verify` da tarefa e abra o PR contra a branch padrão. Pelo MCP, `create_branch`, `commit_files` e `open_pull_request` só aceitam essa branch enquanto o `copilot` detém a tarefa.
3. `complete_task` com `agent: copilot`, `status: REVIEW` e a URL do PR. Como o `copilot` está em `probation`, o servidor recusa o `REVIEW` sem `pr_url` de um PR aberto deste repositório vindo da branch da tarefa; se não puder entregar, use `BLOCKED`. O DevFlow mantém a tarefa em `REVIEW` até o veredito de um agente `heavy` de outra família. O merge é automático após aprovação confiável do DevFlow para o SHA atual e CI verde.
4. Após conferir o ciclo, o operador pode ativar `routing_enabled` e verificar `recommend_agents` em uma tarefa leve de `build` ou `test`. Essa ativação vale para o cadastro do DevFlow Cloud. A extensão de roteamento mantém um cadastro separado.

Para pausar novas atribuições automáticas, use `configure_agent_profile` com `routing_enabled: false`. Para revogar o acesso, remova somente a credencial `copilot` de `MCP_AGENT_TOKENS`. Se for a última entrada, remova o segredo em vez de gravar `{}`.

Referência da sessão e dos cabeçalhos HTTP no [manual do GitHub Copilot CLI](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference#mcp-server-configuration).
