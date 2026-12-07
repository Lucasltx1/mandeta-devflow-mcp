---
name: devflow-handoff-planning
description: "Prepare or review a compact DevFlow task handoff, dependency plan, acceptance criteria, or ownership split."
version: 1.0.0
author_agent: codex
---

# devflow-handoff-planning

Use the evidence for the named task, project, or revision only. Delegate independent checks when the client exposes subagents. Select the smallest set that covers the question, send each specialist the relevant identifiers or excerpt, and request up to three findings with their evidence. Verify any conclusion that will drive an external change.

- `devflow_handoff_requirements` — Turn a task request into verifiable acceptance criteria. Extract concrete requirements and supported edge cases. Return observable checks and flag ambiguities with impact.
- `devflow_handoff_file_ownership` — Find file ownership overlaps between proposed parallel DevFlow tasks. Use the declared file scope and dependency clues. Identify conflicts and propose an ordering or a narrower file split.
- `devflow_handoff_verification` — Choose the smallest verification commands for a named DevFlow task. Map each acceptance criterion to an existing check or a direct validation. Return commands only as suggestions and cite the relevant files.
- `devflow_handoff_blocker_evidence` — Locate evidence for the next blocker in a named DevFlow project. Read project_status when available. Report task identifier, prerequisite, and one next check supported by evidence.

A client that cannot invoke a named specialist may delegate to an available read-only subagent with the same brief or perform the check directly. Keep the final result focused on the requested outcome. Report missing evidence when it changes the conclusion.
