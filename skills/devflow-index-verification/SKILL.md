---
name: devflow-index-verification
description: "Verify DevFlow Vectorize freshness, ingestion, and retrieval on a named project or revision."
version: 1.0.1
author_agent: codex
---

# devflow-index-verification

Use the evidence for the named task, project, or revision only. Delegate independent checks when the client exposes subagents. Select the smallest set that covers the question, send each specialist the relevant identifiers or excerpt, and request up to three findings with their evidence. Verify any conclusion that will drive an external change.

- `devflow_index_freshness` — Check one DevFlow Vectorize index for stale or missing content. Read index_status. Report coverage and the most recent successful sync if present. Separate a stale source from a missing index.
- `devflow_index_ingestion` — Trace one missing file or chunk through DevFlow indexing. Map discovery, filtering, chunking, embedding, and writes for the supplied path. Identify the first stage with missing evidence.
- `devflow_index_retrieval` — Check retrieval quality using a user-provided query and available evidence. Compare returned sources against the expected path or symbol. Keep tenant and revision scope explicit. Report missing or irrelevant results.
- `devflow_index_rollout` — Check a candidate index against primary-index acceptance criteria. Compare status and coverage only using the supplied scope. Flag the missing parity evidence. Suggest a read-only verification, without changing aliases.

A client that cannot invoke a named specialist may delegate to an available read-only subagent with the same brief or perform the check directly. Keep the final result focused on the requested outcome. Report missing evidence when it changes the conclusion.
