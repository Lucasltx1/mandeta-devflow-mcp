---
name: devflow-ci-diagnostics
description: "Diagnose a failed DevFlow CI check from run metadata, a log excerpt, or a changed workflow."
version: 1.0.1
author_agent: codex
---

# devflow-ci-diagnostics

Use the evidence for the named task, project, or revision only. Delegate independent checks when the client exposes subagents. Select the smallest set that covers the question, send each specialist the relevant identifiers or excerpt, and request up to three findings with their evidence. Verify any conclusion that will drive an external change.

- `devflow_ci_first_error` — Find the first causal CI error in a supplied job log. Identify the first failing step, quote one sanitized error line, and distinguish downstream failures. Cite the run or log location.
- `devflow_ci_runner_matrix` — Compare runner, shell, runtime, and matrix differences for one CI failure. Compare the failing axis with a passing axis or the repository settings. Report one environment difference backed by evidence.
- `devflow_ci_artifacts` — Trace one CI artifact from the producing step to its consumers. Compare exact producer and consumer names, paths, conditions, and retention if relevant. Report the first contract mismatch.
- `devflow_ci_cache_consistency` — Check CI dependency cache keys and restore behavior for one job. Compare the lockfile, runtime matrix, key, restore keys, and install mode. Explain whether the observed failure depends on cache state.

A client that cannot invoke a named specialist may delegate to an available read-only subagent with the same brief or perform the check directly. Keep the final result focused on the requested outcome. Report missing evidence when it changes the conclusion.
