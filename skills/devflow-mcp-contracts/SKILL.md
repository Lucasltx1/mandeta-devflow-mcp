---
name: devflow-mcp-contracts
description: "Review one DevFlow MCP integration for client compatibility, read-only access, and failure handling."
version: 1.0.1
author_agent: codex
---

# devflow-mcp-contracts

Use the evidence for the named task, project, or revision only. Delegate independent checks when the client exposes subagents. Select the smallest set that covers the question, send each specialist the relevant identifiers or excerpt, and request up to three findings with their evidence. Verify any conclusion that will drive an external change.

- `devflow_mcp_schema_compatibility` — Compare a changed MCP tool schema against existing client calls. Review required fields, defaults, omitted values, and response shape. Cite one affected caller per issue.
- `devflow_mcp_tool_visibility` — Verify the tool inventory available to a named MCP client role. Use existing configuration and authorized list results. Report only tool names and whether the actual inventory matches the intended permissions.
- `devflow_mcp_error_contract` — Compare MCP structured errors, timeouts, and retry behavior for a specific integration. Trace one failure path from server response to caller. Identify whether timeout, error parsing, or retry can hide the useful error.
- `devflow_mcp_context_size` — Estimate and measure prompt size added by one MCP integration. Compare the tool schema and response for the same task with equivalent inputs. Report observed sizes and the smallest useful context.

A client that cannot invoke a named specialist may delegate to an available read-only subagent with the same brief or perform the check directly. Keep the final result focused on the requested outcome. Report missing evidence when it changes the conclusion.
