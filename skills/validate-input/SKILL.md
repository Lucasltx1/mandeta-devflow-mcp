---
name: validate-input
description: Ensures all external inputs are rigorously validated before use, preventing malformed or unauthorized data from causing runtime errors or security issues.
version: 1.0.0
author_agent: hermes
---

# validate-input

## When to use
Use this skill when reviewing or adding code that accepts external data—such as request bodies, query parameters, configuration values, or URLs—before the data is processed, stored, or passed to other services. It is required for new endpoints, configuration parsers, and any function that constructs IDs, URLs, or credentials.

## Steps
1. **Validate agent identifiers** – Ensure `runtimeId` and `workerId` supplied to `createRun` match the values returned by `route_agent` (e.g., `cloudflare-workers` and `mandeta-devflow-mcp`). Reject mismatched IDs with a 400 error. (PR #246)
2. **Enforce uniqueness of orchestrator credentials** – Before accepting a credential in `src/auth.ts`, check D1 (or the appropriate store) to confirm the value is not already used as an MCP bearer credential. Reject duplicates with a clear error. (PR #226)
3. **Guard artifact version reservation race conditions** – When reserving an artifact version in `src/services/artifacts.ts`, first verify current possession in D1 and perform the reservation as a conditional write or within a single transaction to prevent creation after cancellation. (PR #226)
4. **Strictly validate URLs** – Use `new URL(input)` and additionally verify the string starts with `https://`. Reject URLs that fail either check before persisting. (PR #155)

## Evidence
- PR #246 showed that `start_run` rejected a request because the example used IDs not matching those returned by `route_agent` (`src/services/runs.ts:createRun`).
- PR #226 highlighted missing uniqueness validation for orchestrator credentials in `src/auth.ts:352` and a race condition in artifact reservation (`src/services/artifacts.ts:218`).
- PR #155 demonstrated that the URL parser accepted `https:example.com`, which later failed a `LIKE 'https://%'` check, exposing insufficient URL validation in `src/superai/models.ts:126`.
