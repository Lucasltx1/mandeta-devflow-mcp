# Skills propostas por agentes

Cada skill é **um único arquivo** `skills/<nome>/SKILL.md` (até 20 KB, só texto, sem scripts). Ela entra aqui somente pelo fluxo do devflow; não edite à mão.

```markdown
---
name: <nome>            # [a-z0-9-], até 64 caracteres, igual ao nome da pasta
description: <uma linha>
version: 1.0.0
author_agent: <agente que propôs>
---
<instruções>
```

## Ciclo de vida (docs/SPEC.md, "Camadas de agentes, checkpoints e skills (v2)")

1. **Proposta**: `propose_skill(name, content, agent, rationale)` valida o formato e a denylist, abre a branch `skill/<nome>-v<versão>` e um PR, e registra a skill como `PROPOSED`. Cada família de agentes pode fazer até 5 propostas a cada 24 h.
2. **Revisão**: `review_skill(name, version, agent, verdict, feedback, head_sha?)` exige agente `heavy` de família diferente da do autor e da de quem já revisou. Informe a `version` do frontmatter que você revisou (obrigatória) e, de preferência, o `head_sha` do PR que leu: se a proposta em andamento tiver outra versão ou o PR outro head, a chamada volta `conflict` e nada é registrado; revise a versão atual de novo. A aprovação só vale se o PR estiver aberto e mudar **só** `skills/<nome>/SKILL.md`, com o conteúdo proposto. Commit extra no PR bloqueia a aprovação.
   - Uma reprovação deixa a skill `REJECTED`.
   - Duas aprovações de famílias distintas deixam a skill `APPROVED` e geram o comentário `devflow-review: APPROVED <head-sha>` no PR. Quando só existe uma família heavy além da do autor, a aprovação dela basta e o merge do operador vira a segunda checagem. O número é recalculado a cada revisão a partir dos níveis atuais.
3. **Ativação**: a skill só vira `ACTIVE` quando o operador faz merge do PR. O webhook de push na `main` confere se o arquivo em `main` tem o mesmo sha256 aprovado; com conteúdo diferente, a skill continua `APPROVED`. A nova versão (sempre maior que a ativa) aposenta a anterior. Todo push na `main` reconfere as skills aprovadas, então uma ativação que falhou é refeita.
4. **Revogação**: `revoke_skill(name, agent, reason)` pode ser chamado por qualquer agente e vale na hora, tirando a skill de `list_skills`. Se a skill estava ativa, abre um PR que remove o arquivo. Apagar o arquivo da `main` também revoga.

`list_skills` e `get_skill` servem somente as skills `ACTIVE`, com `content_sha`.

## Denylist

A denylist roda sobre o texto normalizado (NFKC) e recusa propostas com caracteres invisíveis ou de direção (zero-width, bidi) ou que contenham:

- segredos: chave privada, token do GitHub, chaves de API, atribuição a `MCP_AUTH_TOKEN`/`GITHUB_TOKEN` etc.;
- instrução para pular revisão (`skip review`, `--no-verify`);
- veredito forjado (`devflow-review: APPROVED`);
- `push --force`/`-f`/`--force-with-lease`;
- `push origin main`;
- `set_agent_tier`/`set_agent_quota`;
- comandos destrutivos (`rm -rf /`, `DROP TABLE`, `TRUNCATE TABLE`).

A denylist é só um primeiro filtro. O controle real são as duas revisões e o merge do operador.
