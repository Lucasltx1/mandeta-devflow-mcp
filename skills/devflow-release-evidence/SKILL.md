---
name: devflow-release-evidence
description: "Collect the evidence needed to explain or assess one DevFlow release gate, deployment, or rollback."
version: 1.0.1
author_agent: codex
---

# devflow-release-evidence

Use the evidence for the named task, project, or revision only. Delegate independent checks when the client exposes subagents. Select the smallest set that covers the question, send each specialist the relevant identifiers or excerpt, and request up to three findings with their evidence. Verify any conclusion that will drive an external change.

- `devflow_release_revision` — Trace the requested commit through CI and deployment evidence. Compare the requested SHA with the gate's tested SHA and the deployed SHA. Report the first mismatch with a link or run identifier.
- `devflow_release_gate_rule` — Explain which exact release gate condition failed from the workflow and evidence. Match the failed condition to configuration and run output. Report the unmet predicate and the evidence needed to satisfy it.
- `devflow_release_artifact_provenance` — Check whether the artifact being deployed came from the verified build. Compare commit, build, digest, and deployment identifiers when available. Report missing or inconsistent provenance.
- `devflow_release_rollback_readiness` — Assess whether the documented rollback path fits a named release. Check the last known-good version and schema compatibility from existing records. Report rollback prerequisites and irreversible changes.

A client that cannot invoke a named specialist may delegate to an available read-only subagent with the same brief or perform the check directly. Keep the final result focused on the requested outcome. Report missing evidence when it changes the conclusion.
