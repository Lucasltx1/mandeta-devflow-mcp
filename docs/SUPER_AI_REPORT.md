# Super AI Model — Final validation report

devflow-cloud project `super-ai-model`, task #8. First validated on `main` at `17329c1`; **updated on `3216be7` (2026-12-16) to include PR #164, and on `cf5f49b` (2026-12-17) to include #167 and #169**.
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
| Follow-up: material cap 10 → 20 | #167 (no devflow task) | `src/superai/hermes.ts` | n/a |
| Follow-up: Hermes prompt within gateway limits | #169 (no devflow task) | `src/superai/hermes.ts`, `cycle.ts`, `llm-gateway.ts` | n/a |

All PRs merged by the operator. The deploy workflow succeeded for `12c7b9e`, `194d8fe`, `17329c1`, `8be7748` (#164), `3216be7`, `3f5b3de` (#167, 2026-12-16 16:23 UTC) and `cf5f49b` (#169), so migrations 0014–0018, the cron, the `argus` reviewer and both material fixes are live.

### What #167 and #169 changed

They close the "material cap can stall learning" risk found in the first update of this report.

- **#167:** `MAX_MATERIAL_ITEMS` now equals `MAX_SOURCES_PER_CYCLE` (20), so Hermes accepts every summary the Scout can produce in one cycle.
- **#169:** with 20 items, two other limits could still fail the Hermes call and cause the same loop (no source marked seen, all Scout calls repeated every cycle):
  - **Prompt size:** each summary takes up to ~1.8k characters, so more than ~16 relevant summaries exceed the gateway's 32,000-character message limit.
  - **Context query:** the memory search refuses queries over 2,000 characters, and 11 long titles were enough.
- **How #169 fixes them:**
  - `fitMaterial()` passes Hermes only what fits one prompt. The rest stays unmarked, is summarized again next cycle and is logged as `superai.cycle.material_deferred`.
  - The context query is truncated to 2,000 characters.
  - `runIdleLearning` refuses oversized material before any LLM call.

### What #164 changed

- Hermes no longer calls `saveMemory` or proposes skills directly: each learning becomes a **draft** in `learning_drafts` with one `review_loops` row (`target_id = draft:<id>`). Nothing reaches `memories` or Vectorize while a draft is under review.
- **Promotion only on approval:** an approved memory goes through `saveMemory` (credential filter, D1 + Vectorize); an approved skill goes through the skill proposer (PR that still needs `review_skill` and the operator's merge). A rejected draft is discarded. A claim column prevents double promotion; failed promotions are retried by the cron.
- **Reviewers:**
  - MCP tools `list_learning_reviews` (read) and `review_learning` (write). `review_learning` needs an agent-bound token; the reviewer is the token's family, and operator tokens are refused.
  - A scheduled reviewer **`argus`** runs inside the cron. It is registered without task routing and in probation, has its own daily budget, uses its own model (`@cf/openai/gpt-oss-120b`, low reasoning effort, since 2026-12-22) with Hermes' providers as fallback, reviews up to 3 drafts per run, only answers `approved`/`changes_requested`, and never rejects.
  - After 3 rounds the draft escalates to the operator in the `/superai` panel; the operator's approve/reject promotes or discards it.
- The cron now settles closed loops first (no LLM call) and wires the GitHub skill proposer.
- Limitations stated in the PR:
  - `changes_requested` stores no feedback, and Hermes does not revise a draft between rounds.
  - argus and Hermes shared the same model until 2026-12-22. argus now has its own; they share one only when argus falls back.
  - One approval is enough to promote a draft.

Review note: #164 was implemented by a separate session and merged without a cross-family review recorded in devflow. This update checked its description, test results and the wiring points listed below; it is **not** a line-by-line review of its 1207 added lines.

## Verification (run on `3216be7`)

- `npm test`: 31 files / 794 tests passed; node tests 8 passed, 0 failed (first run on `17329c1`: 29 files / 765).
- `npx tsc --noEmit`: exit 0.
- `npx wrangler deploy --dry-run` (on `17329c1`): builds.
- #169 branch (base `3f5b3de`): `npm test` 31 files / 798 tests passed, node tests 8 passed; `npx tsc --noEmit` exit 0. GitHub CI green on the PR and on the deploy of `cf5f49b`.
- Not verified: production `learning_cycles` / `learning_drafts` rows written by the cron (needs D1 access with operator credentials).

## Requirements (SPEC "Requisitos funcionais")

| # | Requirement | Status | Evidence / gap |
|---|---|---|---|
| 1 | 24/7 orchestration via GitHub Actions (cron 15 min + `repository_dispatch`) | **Changed by decision, partial** | Replaced by a Cloudflare Cron Trigger every **30 min** inside the Worker (ADR 48). No event trigger equivalent to `repository_dispatch`. |
| 2 | LLM-free pre-check (tasks + ETag/hash), 0 tokens when idle | **Met** | `precheck.ts` reads ready tasks from the MCP's own D1 (instead of calling `executor_poll` over HTTP) and does a conditional GET + sha256; `superai-cycle` test "noop with zero LLM calls". Settling closed review loops (#164) also runs without LLM. |
| 3 | Open-weight routing Workers AI → Groq → OpenRouter with fallback | **Met, one deviation** | Fallback on 429/5xx/timeout/network, tested. OpenRouter model is `meta-llama/llama-3.1-8b-instruct`, not a `:free` variant: it can bill the OpenRouter account. |
| 4 | Daily token budget per agent; pause and alert at the limit | **Met** (after the budget-pause PR) | Atomic reservation blocks calls once the daily limit is reached (until 00:00 UTC), per agent (`hermes` and `argus` separately), and a manual `paused` flag is honored. The first refusal of the day sets `agent_budgets.exhausted_at` (migration 0019) and logs one `superai.budget.exhausted` error; the cron then pauses Hermes (no fetch, no model call) until the reset clears the mark; the panel shows "sem orçamento até 00:00 UTC". `BudgetExceededError` now has its own name. |
| 5 | Main flow (run pending task, send to review) vs idle learning | **Partial** | Idle learning works end to end and now holds output for review (#164). Two failure cases differ: when the Hermes call fails, the source stays unmarked and is retried (tested since #161); when Hermes answered without valid JSON, the cycle still marked the source as seen and its change was lost. The post-merge review found the second case; since then an unusable reply also leaves the source for the next cycle (`superai-cycle` test "an unusable reply from Hermes"); the skill proposer is wired into the cron (#164). With ready tasks the cycle still only records a `task` cycle and leaves them to the executors; it does not run them. |
| 6 | Cross-review loop until approval or `max_rounds = 3`, then escalate | **Met with #164 (with limits)** | Every Hermes memory/skill is a draft under a review loop; other-family reviewers (`review_learning`, scheduled `argus`) decide; 3 rounds then operator escalation in the panel. Feedback between rounds (review-feedback PR, migration 0020): each verdict keeps the reviewer's reason; after `changes_requested` the draft goes back to Hermes, which rewrites it with that feedback on the next cycle before any reviewer sees it again, and the next reviewer gets the earlier feedback to check it was addressed. Limits: nominal model independence, single approval promotes. |
| 7 | Cloud web panel | **Met, needs config** | `/superai` panel and API (#7); operator approve/reject now promotes/discards drafts (#164). Usable from a browser only after Cloudflare Access is configured (`CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD` are empty in `wrangler.jsonc`). |

## Non-functional requirements

| Requirement | Status | Evidence / gap |
|---|---|---|
| 100% cloud | Met | Everything runs in the Worker (cron, D1, Vectorize, Workers AI), including the `argus` reviewer. |
| Secrets only in cloud env vars | Met | Provider keys only via `wrangler secret put`; validated (≥32 printable chars) and never echoed; no key in code, config or logs (checked all `superai` log calls on `17329c1`). |
| Circuit breaker `max_rounds = 3` | Met | DB CHECK `max_rounds BETWEEN 1 AND 3`, `round <= max_rounds`; the engine escalates at the limit; now exercised by real drafts (#164). |
| Backoff on API failures | Partial | Provider fallback and per-call timeouts exist; no retry with backoff on the same provider. Failed sources and failed promotions are retried on the next cycle (30 min). A source whose summary is not usable waits at least 1 h, doubled at each consecutive failure up to a day (migration 0035). |
| Structured logs per cycle (duration, provider, tokens, action) | Partial | `superai.cycle.done` logs agent, action, cycle id, tokens and counts; duration and provider are stored in `learning_cycles` but not in the log line. |

## Security review

- **Prompt injection:** external content, memories and drafts under review go inside random-tag untrusted blocks; model replies are schema-checked and bounded; an off-schema reviewer reply records nothing.
- **SSRF (Scout):** https only, host names only, default port, redirects re-validated at every hop (max 3), 10 s timeout, 512 KiB cap. Residual: a public name resolving to a private IP is not checked (Workers cannot reach private networks).
- **Panel:** authenticated like `/mcp`, rate-limited, body-bounded, JSON-only; writes operator-only; output escaped; CSP `script-src 'self'`, `nosniff`.
- **Reviewer identity (#164):** `review_learning` takes the reviewer from the agent-bound credential; same family as the author and operator tokens are refused (e2e tests). `argus` acts under a fixed server-side identity.
- **Budget:** every model call goes through the per-agent reservation; noop cycles cost 0 tokens.
- **Memory poisoning:** credential filter now runs before a draft is stored; duplicates checked against memories and pending drafts; promotion needs a cross-family approval. Residual: `argus` falls back to Hermes' providers when its own model fails.
- **Destructive migration:** `0016` rebuilt `review_loops` (DROP after copy); deployed successfully.
- **Production data change outside PRs:** the session that built #164 inserted 11 external sources directly into the production D1 (ids up to 11: Cloudflare product changelogs, TypeScript, zod, vitest releases, among others). They are operational data, not code, but they are not reviewed in any PR.

## Open points (recommended follow-ups)

1. ~~**Material cap can stall learning (high)**~~ **Resolved by #167 and #169** (see above). Remaining: a source whose change is deferred spends Scout tokens again on the next cycle; with many large changes at once, learning takes several cycles.
2. ~~**Budget alert and auto-pause (FR 4)**~~ **Resolved** (see FR 4). The alert is a structured log; routing it to e-mail or chat needs a Workers Logs alert rule, outside this repo.
3. ~~**Review feedback between rounds (FR 6)**~~ **Resolved** (see FR 6). The `/superai` panel does not show the feedback history yet.
4. **OpenRouter `:free` model (FR 3)** if billing must stay at zero.
5. **Cloudflare Access for `/superai` (FR 7).**
6. **Process:** tasks #1–#6 and #8 stay in REVIEW because no reviewer of another family was available; #164, #167 and #169 have no devflow task and no recorded cross-family review.
7. `learning_cycles` grows ~48 rows/day per agent with no retention policy.
