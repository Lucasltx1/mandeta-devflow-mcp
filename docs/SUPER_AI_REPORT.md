# Super AI Model — Final validation report

devflow-cloud project `super-ai-model`, task #8. First validated on `main` at `17329c1`; **updated on `3216be7` (2026-12-16) to include PR #164**.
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
| #8 Final validation | #163 | this report | REVIEW |
| Follow-up: review gate for Hermes output (FR 6) | #164 (no devflow task) | `migrations/0017–0018`, `src/superai/learning-drafts.ts`, `reviewer.ts`; changes in `hermes.ts`, `cycle.ts`, `routes.ts`, `src/mcp/*` | n/a |

All PRs merged by the operator. The deploy workflow succeeded for `12c7b9e`, `194d8fe`, `17329c1`, `8be7748` (#164) and `3216be7`, so migrations 0014–0018, the cron and the `argus` reviewer are live.

### What #164 changed

- Hermes no longer calls `saveMemory` or proposes skills directly: each learning becomes a **draft** in `learning_drafts` with one `review_loops` row (`target_id = draft:<id>`). Nothing reaches `memories` or Vectorize while a draft is under review.
- **Promotion only on approval:** an approved memory goes through `saveMemory` (credential filter, D1 + Vectorize); an approved skill goes through the skill proposer (PR that still needs `review_skill` and the operator's merge). A rejected draft is discarded. A claim column prevents double promotion; failed promotions are retried by the cron.
- **Reviewers:**
  - MCP tools `list_learning_reviews` (read) and `review_learning` (write). `review_learning` needs an agent-bound token; the reviewer is the token's family, and operator tokens are refused.
  - A scheduled reviewer **`argus`** runs inside the cron. It is registered without task routing and in probation, has its own daily budget, uses the reverse provider order, reviews up to 3 drafts per run, only answers `approved`/`changes_requested`, and never rejects.
  - After 3 rounds the draft escalates to the operator in the `/superai` panel; the operator's approve/reject promotes or discards it.
- The cron now settles closed loops first (no LLM call) and wires the GitHub skill proposer.
- Limitations stated in the PR:
  - `changes_requested` stores no feedback, and Hermes does not revise a draft between rounds.
  - argus and Hermes share the same configured providers, so their independence is nominal.
  - One approval is enough to promote a draft.

Review note: #164 was implemented by a separate session and merged without a cross-family review recorded in devflow. This update checked its description, test results and the wiring points listed below; it is **not** a line-by-line review of its 1207 added lines.

## Verification (run on `3216be7`)

- `npm test`: 31 files / 794 tests passed; node tests 8 passed, 0 failed (first run on `17329c1`: 29 files / 765).
- `npx tsc --noEmit`: exit 0.
- `npx wrangler deploy --dry-run` (on `17329c1`): builds.
- Not verified: production `learning_cycles` / `learning_drafts` rows written by the cron (needs D1 access with operator credentials).

## Requirements (SPEC "Requisitos funcionais")

| # | Requirement | Status | Evidence / gap |
|---|---|---|---|
| 1 | 24/7 orchestration via GitHub Actions (cron 15 min + `repository_dispatch`) | **Changed by decision, partial** | Replaced by a Cloudflare Cron Trigger every **30 min** inside the Worker (ADR 48). No event trigger equivalent to `repository_dispatch`. |
| 2 | LLM-free pre-check (tasks + ETag/hash), 0 tokens when idle | **Met** | `precheck.ts` reads ready tasks from the MCP's own D1 (instead of calling `executor_poll` over HTTP) and does a conditional GET + sha256; `superai-cycle` test "noop with zero LLM calls". Settling closed review loops (#164) also runs without LLM. |
| 3 | Open-weight routing Workers AI → Groq → OpenRouter with fallback | **Met, one deviation** | Fallback on 429/5xx/timeout/network, tested. OpenRouter model is `meta-llama/llama-3.1-8b-instruct`, not a `:free` variant: it can bill the OpenRouter account. |
| 4 | Daily token budget per agent; pause and alert at the limit | **Partial** | Atomic reservation blocks calls once the daily limit is reached (until 00:00 UTC), per agent (`hermes` and `argus` separately), and a manual `paused` flag is honored. Reaching the limit does **not** set `paused`, and there is no dedicated alert. |
| 5 | Main flow (run pending task, send to review) vs idle learning | **Partial** | Idle learning works end to end and now holds output for review (#164); the skill proposer is wired into the cron (#164). With ready tasks the cycle still only records a `task` cycle and leaves them to the executors; it does not run them. |
| 6 | Cross-review loop until approval or `max_rounds = 3`, then escalate | **Met with #164 (with limits)** | Every Hermes memory/skill is a draft under a review loop; other-family reviewers (`review_learning`, scheduled `argus`) decide; 3 rounds then operator escalation in the panel. Limits: no feedback between rounds, nominal model independence, single approval promotes. |
| 7 | Cloud web panel | **Met, needs config** | `/superai` panel and API (#7); operator approve/reject now promotes/discards drafts (#164). Usable from a browser only after Cloudflare Access is configured (`CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD` are empty in `wrangler.jsonc`). |

## Non-functional requirements

| Requirement | Status | Evidence / gap |
|---|---|---|
| 100% cloud | Met | Everything runs in the Worker (cron, D1, Vectorize, Workers AI), including the `argus` reviewer. |
| Secrets only in cloud env vars | Met | Provider keys only via `wrangler secret put`; validated (≥32 printable chars) and never echoed; no key in code, config or logs (checked all `superai` log calls on `17329c1`). |
| Circuit breaker `max_rounds = 3` | Met | DB CHECK `max_rounds BETWEEN 1 AND 3`, `round <= max_rounds`; the engine escalates at the limit; now exercised by real drafts (#164). |
| Backoff on API failures | Partial | Provider fallback and per-call timeouts exist; no retry with backoff on the same provider. Failed sources and failed promotions are retried on the next cycle (30 min). |
| Structured logs per cycle (duration, provider, tokens, action) | Partial | `superai.cycle.done` logs agent, action, cycle id, tokens and counts; duration and provider are stored in `learning_cycles` but not in the log line. |

## Security review

- **Prompt injection:** external content, memories and drafts under review go inside random-tag untrusted blocks; model replies are schema-checked and bounded; an off-schema reviewer reply records nothing.
- **SSRF (Scout):** https only, host names only, default port, redirects re-validated at every hop (max 3), 10 s timeout, 512 KiB cap. Residual: a public name resolving to a private IP is not checked (Workers cannot reach private networks).
- **Panel:** authenticated like `/mcp`, rate-limited, body-bounded, JSON-only; writes operator-only; output escaped; CSP `script-src 'self'`, `nosniff`.
- **Reviewer identity (#164):** `review_learning` takes the reviewer from the agent-bound credential; same family as the author and operator tokens are refused (e2e tests). `argus` acts under a fixed server-side identity.
- **Budget:** every model call goes through the per-agent reservation; noop cycles cost 0 tokens.
- **Memory poisoning:** credential filter now runs before a draft is stored; duplicates checked against memories and pending drafts; promotion needs a cross-family approval. Residual: `argus` uses the same providers as Hermes.
- **Destructive migration:** `0016` rebuilt `review_loops` (DROP after copy); deployed successfully.
- **Production data change outside PRs:** the session that built #164 inserted 11 external sources directly into the production D1 (ids up to 11: Cloudflare product changelogs, TypeScript, zod, vitest releases, among others). They are operational data, not code, but they are not reviewed in any PR.

## Open points (recommended follow-ups)

1. **Material cap can stall learning (new, high):** `hermes.ts` refuses more than 10 material items (`MAX_MATERIAL_ITEMS = 10`) while the Scout can summarize up to 20 sources per cycle, and 11 sources are now enabled. If more than 10 summaries come back relevant, `runIdleLearning` throws before recording a cycle, no source is marked seen, and the next cycle summarizes all of them again: Scout tokens are spent every 30 min until the budget runs out, with nothing learned. Fix: pass at most 10 items to Hermes and mark seen only the sources whose material was consumed (the rest wait for the next cycle).
2. **Budget alert and auto-pause (FR 4):** set `paused` or emit `superai.budget.exhausted` when the limit is hit; give `BudgetExceededError` its own name.
3. **Review feedback between rounds (FR 6):** store reviewer feedback and let Hermes revise the draft, so rounds 2 and 3 are not repeats.
4. **OpenRouter `:free` model (FR 3)** if billing must stay at zero.
5. **Cloudflare Access for `/superai` (FR 7).**
6. **Process:** tasks #1–#6 and #8 stay in REVIEW because no reviewer of another family was available; #164 has no devflow task and no recorded cross-family review.
7. `learning_cycles` grows ~48 rows/day per agent with no retention policy.
