# Project executor pool

Run `node cloud-agents/pool.mjs PROJECT` from a trusted checkout after creating the project. Keep it running while the project accepts work. Each enabled adapter polls the project and runs one job at a time. The launcher skips missing configurations and does not install clients or issue credentials. Use a service supervisor to restart a failed worker. A stopped process loses presence after 90 seconds.

Copilot uses its installed, authenticated CLI and the existing DevFlow MCP configuration. Other families need a trusted native executable at the absolute path in `DEVFLOW_<FAMILY>_EXECUTOR`. It receives the project slug and positive task number as separate arguments. Use uppercase family names with hyphens replaced by underscores. Supply a separate `DEVFLOW_<FAMILY>_TOKEN` through a secret manager. Do not share identities. A desktop-only integration can use the MCP polling contract directly from its own client. Register only runners that are ready to work.

An adapter must check its own identity, claim its assigned task, load context, respect file scope, heartbeat long jobs and finish with REVIEW and a PR or report BLOCKED. The local wrapper times out after ten minutes. The coordinator recovers abandoned leases. Use a separate OS account or container per runner for isolation. Environment filtering alone does not isolate the filesystem. No task text is passed to a shell.

For unattended Claude, Codex and Copilot CLIs with quota detection, use the local runner described in `mcp-auto-sync/README.md`. Do not run both for the same family and project.

Use `node cloud-agents/executor.mjs FAMILY PROJECT once` for one poll and at most one implementation. Use `register` to announce a ready client before a batch and `poll` to refresh that client and list its ready sequence numbers without spawning a process. Both require the corresponding authenticated family. An operator connection cannot announce an executor. The project queue only dispatches tasks created without an assignee. Explicit assignments keep the existing manual workflow.

Review must come from a different eligible family. A trusted approval on the current PR head and successful CI trigger the existing merge and deployment workflows. Never auto-approve on the basis of CI alone.

## Pickup and recovery

A pending task can move to another active family after 120 seconds without a claim. An expired lease returns work to the live queue. Rework with an existing pull request stays with the family that owns its branch.
