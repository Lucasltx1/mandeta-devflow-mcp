"""The shipped agent rules: own identity only, required guidance, and safe injection."""

import re
from pathlib import Path

import pytest

from cli.config import ALLOWED_AGENTS
from cli.injector import inject_block

TEMPLATES = Path(__file__).resolve().parents[1] / "templates"

REQUIRED = {
    "user request wins": "O pedido explícito do usuário e as regras do repositório prevalecem",
    "only the user waives": "Só o usuário pode dispensar o MCP",
    "always consult": "mesmo quando o usuário não mencionar o MCP",
    "small work needs no project": "sem criar projeto",
    "called by another agent": "Acionado por outro agente",
    "local plan is not duplicated": "não o duplique",
    "existing slug": "`<slug>-<assunto>`",
    "no secrets": "segredos ou dados pessoais",
    "lease": "`heartbeat_task`",
    "claim again after changes": "CHANGES_REQUESTED",
    "draft pull request": "PR em draft",
    "other repository": "sem `pr_url`",
    "probation cannot deliver elsewhere": "No nível `probation`, `claim_task` aceita a tarefa, mas `complete_task` recusa essa entrega. Para não ficar com uma tarefa sem caminho de entrega, a recomendação é não reivindicar",
    "MCP unavailable": "MCP indisponível",
    "denied access stops": "Se o acesso for negado (credencial ou permissão), pare",
    "resume without duplicates": "consulte `project_status` de novo antes de registrar",
    "draft exit sequence": "inicia o CI; com o CI verde, o workflow de merge confere as condições do PR e o veredito APPROVED do commit atual e faz o merge, que dispara o deploy",
    "approval outside draft merges": "Fora do draft e com o CI verde, registrar o APPROVED também leva ao merge",
    "operator merges": "O merge é do operador",
}


def _read(agent: str) -> str:
    return (TEMPLATES / f"{agent}.md").read_text(encoding="utf-8")


def test_every_supported_agent_has_exactly_one_template():
    assert {path.stem for path in TEMPLATES.glob("*.md")} == set(ALLOWED_AGENTS)


@pytest.mark.parametrize("agent", ALLOWED_AGENTS)
def test_template_only_uses_its_own_identity(agent):
    text = _read(agent)

    assert set(re.findall(r'agent="([^"]+)"', text)) == {agent}
    assert f"`{agent}/<slug>-<tarefa>`" in text
    for other in set(ALLOWED_AGENTS) - {agent}:
        assert f"`{other}/" not in text


@pytest.mark.parametrize("rule", REQUIRED)
@pytest.mark.parametrize("agent", ALLOWED_AGENTS)
def test_template_covers_required_rule(agent, rule):
    assert REQUIRED[rule] in _read(agent)


@pytest.mark.parametrize("agent", ALLOWED_AGENTS)
def test_template_replaces_the_managed_block_and_is_idempotent(agent, tmp_path):
    target = tmp_path / "RULES.md"
    target.write_bytes(b"# pessoal\r\n")
    inject_block(target, "REGRA ANTIGA\n")

    assert inject_block(target, _read(agent)) is True
    updated = target.read_bytes()

    assert updated.startswith(b"# pessoal\r\n")
    assert b"REGRA ANTIGA" not in updated
    assert inject_block(target, _read(agent)) is False
    assert target.read_bytes() == updated
