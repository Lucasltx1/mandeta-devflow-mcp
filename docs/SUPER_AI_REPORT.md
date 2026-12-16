# Super AI Model — Final validation report

devflow-cloud project `super-ai-model`, task #8. Validated on `main` at `17329c1` (2026-12-16).
The super-ai model lives inside this Worker (ADR: memory 48, "super-ai-model lives in the Worker; do not write Python").

## Delivered

| Task | PR | Module | devflow status |
|---|---|---|---|
| #1 Data models, D1 tables, config | #155 (+ #159 `rejected` status) | `migrations/0014–0016`, `src/superai/models.ts`, `config.ts` | REVIEW (no cross-family reviewer) |
| #2 LLM gateway, fallback, budget | #156 | `src/superai/llm-gateway.ts`, `budget.ts` | REVIEW |
| #3 LLM-free pre-check, Scout | #160 | `src/superai/precheck.ts`, `scout.ts` | REVIEW |
| #4 Hermes idle learning | #158 | `src/superai/hermes.ts` | REVIEW |
| #5 Cross-review engine, circuit breaker | #157 | `src/superai/review-loop.ts`, `migrations/0015` | REVIEW |
| #6 Cron Trigger 24/7 cycle | #161 | `src/superai/cycle.ts`, `src/index.ts`, `wrangler.jsonc` | REVIEW |
| #7 Monitoring API and panel | #162 (antigravity; reviewed by claude) | `src/superai/routes.ts` | COMPLETE |

All PRs merged by the operator. The deploy workflow succeeded for `12c7b9e`, `194d8fe` and `17329c1`, so migrations 0014–0016 and the cron are live.

## Verification (run on `17329c1`)

- `npm test`: 29 files / 765 tests passed; node tests 8 passed, 0 failed.
- The 7 super-ai test files alone: 205 tests passed.
- `npx tsc --noEmit`: exit 0.
- `npx wrangler deploy --dry-run`: builds (1769.86 KiB, gzip 334.03 KiB).
- Not verified: that a production cron run has already written a `learning_cycles` row (needs D1 access with operator credentials).

## Requirements (SPEC "Requisitos funcionais")

| # | Requirement | Status | Evidence / gap |
|---|---|---|---|
| 1 | 24/7 orchestration via GitHub Actions (cron 15 min + `repository_dispatch`) | **Changed by decision, partial** | Replaced by a Cloudflare Cron Trigger every **30 min** inside the Worker (ADR 48). No event trigger equivalent to `repository_dispatch`. |
| 2 | LLM-free pre-check (tasks + ETag/hash), 0 tokens when idle | **Met** | `precheck.ts` reads ready tasks from the MCP's own D1 (instead of calling `executor_poll` over HTTP) and does a conditional GET + sha256; `superai-cycle` test "noop with zero LLM calls". |
| 3 | Open-weight routing Workers AI → Groq → OpenRouter with fallback | **Met, one deviation** | Fallback on 429/5xx/timeout/network, tested. OpenRouter model is `meta-llama/llama-3.1-8b-instruct`, not a `:free` variant: it can bill the OpenRouter account. |
| 4 | Daily token budget per agent; pause and alert at the limit | **Partial** | Atomic reservation blocks calls once the daily limit is reached (until 00:00 UTC) and a manual `paused` flag is honored. Reaching the limit does **not** set `paused`, and there is no dedicated alert: only a generic `ServiceError` in `superai.scout.summary_failed` / `superai.idle_learning.failed` logs. |
| 5 | Main flow (run pending task, send to review) vs idle learning | **Partial** | Idle learning works end to end (Scout → Hermes → `saveMemory` + Vectorize), tested. With ready tasks the cycle only records a `task` cycle and leaves them to the executors; it does not run them. `propose_skill` is implemented in Hermes but **not wired** into the cron cycle, so no skill PR is opened automatically. |
| 6 | Cross-review loop until unanimous approval or `max_rounds = 3`, then escalate | **Partial (not wired)** | The engine (`review-loop.ts`) enforces 3 rounds, cross-family reviewers, one pending loop per target and escalation, and is tested; the panel lets the operator approve/reject escalations. But **nothing opens a review loop**: Hermes saves memories directly, and no reviewer agent is invoked. |
| 7 | Cloud web panel | **Met, needs config** | `/superai` panel and API (#7). Usable from a browser only after Cloudflare Access is configured (`CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD` are empty in `wrangler.jsonc`). |

## Non-functional requirements

| Requirement | Status | Evidence / gap |
|---|---|---|
| 100% cloud | Met | Everything runs in the Worker (cron, D1, Vectorize, Workers AI). |
| Secrets only in cloud env vars | Met | Provider keys only via `wrangler secret put`; validated (≥32 printable chars) and never echoed; no key in code, config or logs (checked all `superai` log calls). |
| Circuit breaker `max_rounds = 3` | Met (engine) | DB CHECK `max_rounds BETWEEN 1 AND 3`, `round <= max_rounds`; engine escalates at the limit; concurrent verdicts conflict. Effective only once loops are opened (see FR 6). |
| Backoff on API failures | Partial | Provider fallback and per-call timeouts exist; no retry with backoff on the same provider. Failed sources are retried on the next cycle (30 min). |
| Structured logs per cycle (duration, provider, tokens, action) | Partial | `superai.cycle.done` logs agent, action, cycle id, tokens and counts; duration and provider are stored in `learning_cycles` (`started_at`, `finished_at`, `provider`) but not in the log line. |

## Security review

- **Prompt injection:** external content and memories go inside random-tag untrusted blocks; model replies are schema-checked and bounded; output can only become validated memories or a skill PR that still needs review and operator merge.
- **SSRF (Scout):** https only, host names only (IP literals, `localhost`, internal suffixes refused), default port, redirects re-validated at every hop (max 3), 10 s timeout, 512 KiB cap. Residual: a public name resolving to a private IP is not checked (Workers cannot reach private networks).
- **Panel:** authenticated like `/mcp`, rate-limited, body-bounded, JSON-only; writes operator-only (agent and read-only tokens get 403); output escaped; CSP `script-src 'self'`, `nosniff`.
- **Budget:** every model call goes through the per-agent reservation; noop cycles cost 0 tokens.
- **Memory poisoning:** credential filter in `saveMemory`, semantic duplicate check (score ≥ 0.9), provenance tags. Gap: memories are promoted without cross-review (FR 6).
- **Destructive migration:** `0016` rebuilt `review_loops` (DROP after copy); deployed successfully.

## Open points (recommended follow-ups)

1. **Wire the review loop (FR 6):** open a `review_loops` row for each Hermes memory/skill and invoke a reviewer agent of another family; until then memories are promoted unreviewed.
2. **Budget alert and auto-pause (FR 4):** set `paused` or emit `superai.budget.exhausted` when the limit is hit; give `BudgetExceededError` its own name.
3. **Skill proposals in the cycle (FR 5):** wire `SkillProposer` (services/skills.ts + GitHub port).
4. **OpenRouter `:free` model (FR 3)** if billing must stay at zero.
5. **Cloudflare Access for `/superai` (FR 7).**
6. **Process:** tasks #1–#6 stay in REVIEW because no reviewer of another family was available (codex without token, hermes without review capability).
7. `learning_cycles` grows ~48 rows/day per agent with no retention policy.
