# ADR-007: Manutenção e Retenção de Artefatos V3

- **Status:** Proposto
- **Data:** 2026-12-22
- **Contexto:** Uma exclusão grande ou interrompida deixa versões cobradas na cota até alguém chamar `release`, e uma gravação sem resposta fica reservada até alguém chamar `reconcile`. Nenhuma das duas era acionada, nem por ferramenta nem por agenda. Também não havia prazo para guardar artefatos.

## Decisão

1. **Retomada automática:** o Cron Trigger `7,17,37 * * * *` executa `maintainArtifacts` no minuto 17. Os outros dois minutos são da retomada dos runs (ADR-006). Cada execução resolve até 8 gravações incertas com mais de 1 hora e libera até 100 versões já excluídas ou substituídas. O que sobrar fica para a hora seguinte. A liberação é registrada no D1 a cada 25 versões, para que uma execução cortada pelo limite de CPU do plano Free (10 ms por cron) ainda avance. A fila segue a última tentativa (`attempted_at`) ou, sem nenhuma, a data da gravação ou da exclusão: o que falha vai para o fim e não impede os demais. A tentativa é registrada logo antes do trabalho, a cada gravação incerta e a cada 25 versões, então uma execução interrompida deixa no início da fila o que não alcançou. As gravações incertas e as versões a liberar se alternam no começo da execução, a cada hora: uma chamada ao R2 que nunca responde em uma das filas atrasa a outra, mas não a bloqueia.
2. **Cron separado:** cada disparo é uma invocação com seu próprio limite de 50 consultas D1 do plano Free. Assim, a manutenção não disputa consultas com o ciclo do super-ai nem com os runs.
3. **Uma execução por vez:** a tabela `job_leases` guarda uma reserva de 20 minutos, mais que os 15 minutos que um cron pode durar. Se a execução morrer, a reserva vence antes da próxima hora.
4. **Exclusão manual só do operador:** `manage_artifacts` exige projeto, run e `confirm=true`. Credenciais de agente e de leitura não têm acesso.
5. **Retenção por idade desligada por padrão:** excluir não tem volta, então nenhum artefato ativo sai por idade sem configuração. Com `V3_ARTIFACT_RETENTION_DAYS` (1 a 3650), cada execução retira até 100 artefatos gravados há mais tempo que o prazo, contado da gravação da versão ativa. Um valor inválido interrompe a manutenção com erro, em vez de assumir um prazo. Defina a variável em `vars` no `wrangler.jsonc`, por PR: se for criada no painel, o próximo deploy a remove e a retenção desliga.
6. **Marcadores ficam:** os objetos vazios que substituem as versões removidas nunca são apagados, pois barram uma gravação atrasada.

## Consumo

| Recurso | Sem trabalho | Máximo por execução | Máximo por mês (720 execuções) |
| --- | --- | --- | --- |
| Consultas D1 | 4 (5 com retenção) | 43, com 8 gravações incertas e 100 versões; o teste exige no máximo 50 | 30.960 |
| R2 classe A (escrita) | 0 | 108 | 77.760, de 1 milhão gratuito |
| R2 classe B (leitura) | 0 | 8 | 5.760, de 10 milhões gratuitos |

## Consequências

- O Worker passa a usar 2 Cron Triggers. O plano Free permite 5 por conta, e o `extensao-mcp` usa outros 2.
- Depois de uma exclusão interrompida, a cota volta ao valor certo a uma taxa de 100 versões por hora. Para liberar antes, o operador chama `release`.
- Se o R2 falhar em uma versão, ela continua cobrada e volta ao fim da fila para nova tentativa; o log `v3.artifact_maintenance.partial` traz a contagem, e `v3.artifacts.settle_failed` ou `v3.artifacts.release_failed`, a primeira causa.
- Ligar a retenção vale para todos os projetos. Prazo por projeto exigiria outra configuração e não foi incluído.
