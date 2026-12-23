/**
 * Authenticated HTTP routes and lightweight web panel for super-ai under `/superai`.
 * Every route (including the HTML/JS/CSS panel) enforces `authenticate()` from `src/auth.ts`.
 * Write routes allow only operator principals (`bearer`, `access_user`, `access_service_token`),
 * rejecting `read_only_bearer` and `agent_bearer` with 403.
 */
import type { Principal } from "../auth";
import type { AppEnv } from "../env";
import { logger } from "../logger";
import { ServiceError } from "../services/errors";
import { githubSkillProposer, listDraftHistory, settleDraft } from "./learning-drafts";
import { reviewLoopFromRow } from "./models";
import { listEscalated } from "./review-loop";
import { addExternalSource } from "./scout";

const log = logger.child({ component: "superai-routes" });

const JSON_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

const PANEL_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function isOperator(principal: Principal): boolean {
  return principal.kind === "bearer" || principal.kind === "access_user" || principal.kind === "access_service_token";
}

function principalLabel(principal: Principal): string {
  switch (principal.kind) {
    case "agent_bearer":
      return principal.agent;
    case "access_user":
      return principal.email;
    case "access_service_token":
      return `service:${principal.clientId}`;
    case "bearer":
      return "operator";
    case "read_only_bearer":
      return "read_only";
  }
}

async function parseJsonBody(request: Request): Promise<Record<string, unknown> | Response> {
  const ct = request.headers.get("Content-Type") ?? "";
  if (!/^application\/json\b/i.test(ct)) {
    return jsonResponse({ success: false, data: null, error: "unsupported_media_type" }, 415);
  }
  try {
    const parsed: unknown = await request.json();
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return jsonResponse({ success: false, data: null, error: "invalid_json" }, 400);
    }
    return parsed as Record<string, unknown>;
  } catch {
    return jsonResponse({ success: false, data: null, error: "invalid_json" }, 400);
  }
}

export const PANEL_HTML = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Super AI Model — Painel 24/7</title>
  <link rel="stylesheet" href="/superai/styles.css" />
</head>
<body>
  <header class="topbar">
    <div>
      <h1>Super AI Model</h1>
      <p class="subtitle">Monitoramento 24/7, orçamentos de tokens e aprovações</p>
    </div>
    <button id="refresh-btn" class="btn">Atualizar</button>
  </header>

  <main class="container">
    <div id="status-banner" class="banner hidden"></div>

    <section class="card">
      <h2>Agentes &amp; Orçamento Diário</h2>
      <div id="agents-grid" class="grid">
        <div class="skeleton">Carregando agentes...</div>
      </div>
    </section>

    <section class="card">
      <h2>Escalonamentos Pendentes (max_rounds = 3)</h2>
      <div id="escalations-list" class="list">
        <div class="skeleton">Carregando escalonamentos...</div>
      </div>
    </section>

    <section class="card">
      <h2>Revisões &amp; Feedback</h2>
      <div id="drafts-list" class="list">
        <div class="skeleton">Carregando rascunhos...</div>
      </div>
    </section>

    <section class="card">
      <h2>Feed de Aprendizado 24h</h2>
      <div id="cycles-list" class="list">
        <div class="skeleton">Carregando histórico...</div>
      </div>
    </section>
  </main>

  <script src="/superai/app.js"></script>
</body>
</html>
`;

export const PANEL_CSS = `:root {
  color-scheme: dark;
  --bg: #0b0f17;
  --card: #131a26;
  --border: #243044;
  --text: #e6edf3;
  --muted: #8b949e;
  --accent: #3b82f6;
  --ok: #22c55e;
  --warn: #f59e0b;
  --err: #ef4444;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: system-ui, -apple-system, sans-serif;
  background: var(--bg);
  color: var(--text);
}
.topbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 16px 24px;
  border-bottom: 1px solid var(--border);
  background: var(--card);
}
h1 { margin: 0; font-size: 1.25rem; }
.subtitle { margin: 4px 0 0; color: var(--muted); font-size: 0.875rem; }
.container { max-width: 1040px; margin: 24px auto; padding: 0 16px; display: grid; gap: 20px; }
.card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 16px; }
.card h2 { margin: 0 0 12px; font-size: 1rem; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; }
.agent-card { border: 1px solid var(--border); border-radius: 8px; padding: 12px; background: #0f1520; }
.agent-head { display: flex; justify-content: space-between; align-items: center; }
.agent-meta { margin-top: 6px; }
.badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.75rem; font-weight: 600; }
.badge.ok { background: rgba(34,197,94,0.15); color: var(--ok); }
.badge.paused { background: rgba(239,68,68,0.15); color: var(--err); }
.progress { height: 6px; background: var(--border); border-radius: 999px; overflow: hidden; margin-top: 8px; }
.progress > div { height: 100%; background: var(--accent); }
.list { display: grid; gap: 10px; }
.item { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; background: #0f1520; }
.actions { display: flex; gap: 8px; }
.muted { color: var(--muted); font-size: 0.85rem; }
.btn { background: var(--accent); color: #fff; border: 0; border-radius: 6px; padding: 8px 14px; cursor: pointer; font-weight: 600; }
.btn.ok { background: var(--ok); color: #052e16; }
.btn.err { background: var(--err); }
.banner { padding: 12px 16px; border-radius: 8px; background: rgba(239,68,68,0.15); border: 1px solid var(--err); color: var(--text); }
.hidden { display: none; }
.draft { display: block; }
.draft-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.excerpt { margin: 6px 0 0; }
.badge.warn { background: rgba(245,158,11,0.15); color: var(--warn); }
.badge.info { background: rgba(59,130,246,0.15); color: var(--accent); }
.feedback { list-style: none; margin: 10px 0 0; padding: 0 0 0 12px; border-left: 2px solid var(--border); display: grid; gap: 6px; }
.feedback .verdict-ok { color: var(--ok); font-weight: 600; }
.feedback .verdict-changes { color: var(--warn); font-weight: 600; }
.skeleton, .empty { color: var(--muted); padding: 12px 0; font-size: 0.9rem; }
`;

export const PANEL_JS = `function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function fetchJson(url, options) {
  const res = await fetch(url, options);
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false) {
    throw new Error(body.error || "HTTP " + res.status);
  }
  return body.data;
}

function showError(msg) {
  const banner = document.getElementById("status-banner");
  if (!msg) {
    banner.classList.add("hidden");
    banner.textContent = "";
    return;
  }
  banner.textContent = "Erro: " + msg;
  banner.classList.remove("hidden");
}

function renderAgents(agents) {
  const el = document.getElementById("agents-grid");
  if (!agents || agents.length === 0) {
    el.innerHTML = '<div class="empty">Nenhum agente configurado.</div>';
    return;
  }
  el.innerHTML = agents.map((a) => {
    const pct = a.dailyTokenLimit > 0 ? Math.min(100, Math.round((a.tokensUsedToday / a.dailyTokenLimit) * 100)) : 0;
    const statusClass = a.paused || a.exhausted ? "paused" : "ok";
    const statusLabel = a.paused ? "pausado" : a.exhausted ? "sem orçamento até 00:00 UTC" : "ativo";
    return '<div class="agent-card">' +
      '<div class="agent-head">' +
      '<strong>' + escapeHtml(a.agentId) + '</strong>' +
      '<span class="badge ' + statusClass + '">' + statusLabel + '</span>' +
      '</div>' +
      '<div class="muted agent-meta">' + escapeHtml(a.tokensUsedToday) + ' / ' + escapeHtml(a.dailyTokenLimit) + ' tokens</div>' +
      '<div class="progress"><div data-pct="' + pct + '"></div></div>' +
      '</div>';
  }).join("");
  // The CSP blocks inline style attributes; setting the width through the CSSOM is allowed.
  el.querySelectorAll("[data-pct]").forEach((bar) => {
    bar.style.width = bar.getAttribute("data-pct") + "%";
  });
}

function renderEscalations(escalations) {
  const el = document.getElementById("escalations-list");
  if (!escalations || escalations.length === 0) {
    el.innerHTML = '<div class="empty">Nenhum escalonamento pendente.</div>';
    return;
  }
  el.innerHTML = escalations.map((e) => {
    return '<div class="item">' +
      '<div><strong>' + escapeHtml(e.targetType) + ' #' + escapeHtml(e.targetId) + '</strong>' +
      '<div class="muted">Rodadas: ' + escapeHtml(e.round) + '/' + escapeHtml(e.maxRounds) + ' | Autor: ' + escapeHtml(e.authorAgent || "desconhecido") + '</div></div>' +
      '<div class="actions">' +
      '<button class="btn ok" data-action="decide" data-id="' + escapeHtml(e.id) + '" data-decision="approved">Aprovar</button>' +
      '<button class="btn err" data-action="decide" data-id="' + escapeHtml(e.id) + '" data-decision="rejected">Rejeitar</button>' +
      '</div></div>';
  }).join("");
}

function renderCycles(cycles) {
  const el = document.getElementById("cycles-list");
  if (!cycles || cycles.length === 0) {
    el.innerHTML = '<div class="empty">Nenhum ciclo registrado ainda.</div>';
    return;
  }
  el.innerHTML = cycles.map((c) => {
    return '<div class="item">' +
      '<div><strong>' + escapeHtml(c.mode) + '</strong> — ' + escapeHtml(c.agent_id || "sistema") +
      '<div class="muted">' + escapeHtml(c.result_summary || "") + '</div></div>' +
      '<div class="muted">' + escapeHtml(c.tokens_used || 0) + ' tokens</div>' +
      '</div>';
  }).join("");
}

const DRAFT_STATES = {
  awaiting: ["warn", "aguardando o autor revisar"],
  reviewing: ["info", "em revisão"],
  escalated: ["paused", "escalado ao operador"],
  promoted: ["ok", "promovido"],
  discarded: ["paused", "descartado"],
};

function draftState(d) {
  if (d.status === "promoted") return DRAFT_STATES.promoted;
  if (d.status === "discarded") return DRAFT_STATES.discarded;
  if (d.loopStatus === "escalated") return DRAFT_STATES.escalated;
  if (d.awaitingRevision) return DRAFT_STATES.awaiting;
  return DRAFT_STATES.reviewing;
}

function renderFeedback(list) {
  if (!list || list.length === 0) return '<div class="muted">Sem veredito ainda.</div>';
  return '<ul class="feedback">' + list.map((f) => {
    const ok = f.verdict === "approved";
    return '<li><span class="' + (ok ? "verdict-ok" : "verdict-changes") + '">' +
      (ok ? "Aprovado" : "Pediu mudanças") + '</span> ' +
      '<span class="muted">rodada ' + escapeHtml(f.round) + ' · ' + escapeHtml(f.reviewer) + '</span>' +
      '<div>' + escapeHtml(f.feedback || "(sem motivo)") + '</div></li>';
  }).join("") + '</ul>';
}

function renderDrafts(drafts) {
  const el = document.getElementById("drafts-list");
  if (!drafts || drafts.length === 0) {
    el.innerHTML = '<div class="empty">Nenhum rascunho de aprendizado ainda.</div>';
    return;
  }
  el.innerHTML = drafts.map((d) => {
    const state = draftState(d);
    const meta = escapeHtml(d.kind) + ' #' + escapeHtml(d.id) + ' · ' + escapeHtml(d.authorAgent) +
      ' · rodada ' + escapeHtml(d.round) + '/' + escapeHtml(d.maxRounds) +
      ' · versão ' + escapeHtml(d.revision + 1) + (d.promotedRef ? ' · ' + escapeHtml(d.promotedRef) : '');
    return '<div class="item draft">' +
      '<div class="draft-head"><div><strong>' + escapeHtml(d.title) + '</strong>' +
      '<div class="muted">' + meta + '</div></div>' +
      '<span class="badge ' + state[0] + '">' + escapeHtml(state[1]) + '</span></div>' +
      (d.excerpt ? '<p class="muted excerpt">' + escapeHtml(d.excerpt) + '</p>' : '') +
      renderFeedback(d.feedback) +
      '</div>';
  }).join("");
}

async function decide(id, decision) {
  try {
    await fetchJson("/superai/api/learning/review/" + encodeURIComponent(id), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision }),
    });
    await loadAll();
  } catch (err) {
    showError(err.message);
  }
}

async function loadAll() {
  showError(null);
  try {
    const [status, history, drafts] = await Promise.all([
      fetchJson("/superai/api/agents/status"),
      fetchJson("/superai/api/learning/history"),
      fetchJson("/superai/api/learning/drafts"),
    ]);
    renderAgents(status.agents);
    renderEscalations(history.escalations);
    renderDrafts(drafts.drafts);
    renderCycles(history.cycles);
  } catch (err) {
    showError(err.message);
  }
}

document.getElementById("escalations-list").addEventListener("click", (ev) => {
  const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-action="decide"]') : null;
  if (!btn) return;
  decide(btn.getAttribute("data-id"), btn.getAttribute("data-decision"));
});
document.getElementById("refresh-btn").addEventListener("click", loadAll);
loadAll();
`;

export async function handleSuperAiRoute(
  request: Request,
  env: AppEnv,
  principal: Principal,
): Promise<Response> {
  const { pathname } = new URL(request.url);
  const method = request.method.toUpperCase();

  // Static panel assets (authenticated)
  if (method === "GET" && (pathname === "/superai" || pathname === "/superai/")) {
    return new Response(PANEL_HTML, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": PANEL_CSP,
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  if (method === "GET" && pathname === "/superai/styles.css") {
    return new Response(PANEL_CSS, {
      status: 200,
      headers: {
        "Content-Type": "text/css; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  if (method === "GET" && pathname === "/superai/app.js") {
    return new Response(PANEL_JS, {
      status: 200,
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  // API: health
  if (method === "GET" && pathname === "/superai/api/health") {
    return jsonResponse({
      success: true,
      data: {
        status: "ok",
        principal: principalLabel(principal),
        vectorize: Boolean(env.VECTORIZE),
        ai: Boolean(env.AI),
      },
      error: null,
    });
  }

  // API: agents status & budgets
  if (method === "GET" && pathname === "/superai/api/agents/status") {
    const { results } = await env.DB.prepare(
      "SELECT agent_id, daily_token_limit, tokens_used_today, reset_at, paused, exhausted_at FROM agent_budgets ORDER BY agent_id",
    ).all();
    const now = Date.now();
    const agents = results.map((row) => {
      const r = row as Record<string, unknown>;
      const resetAt = Number(r.reset_at ?? 0);
      return {
        // Out of budget for the current UTC day; a past day's mark is cleared on the agent's next call.
        exhausted: r.exhausted_at !== null && r.exhausted_at !== undefined && resetAt > now,
        agentId: String(r.agent_id),
        dailyTokenLimit: Number(r.daily_token_limit ?? 0),
        tokensUsedToday: Number(r.tokens_used_today ?? 0),
        resetAt,
        paused: Boolean(r.paused),
      };
    });
    return jsonResponse({ success: true, data: { agents }, error: null });
  }

  // API: learning history & escalated review loops
  if (method === "GET" && pathname === "/superai/api/learning/history") {
    const { results: cycles } = await env.DB.prepare(
      `SELECT * FROM (SELECT id, started_at, finished_at, mode, agent_id, provider, tokens_used, result_summary FROM learning_cycles
         ORDER BY started_at DESC, id DESC LIMIT 50)
       UNION ALL
       SELECT * FROM (SELECT id, started_at, finished_at, 'skill_scan', agent_id, NULL, tokens_used,
           COALESCE(outcome, 'running') || COALESCE(': ' || detail, '') FROM skill_scans ORDER BY started_at DESC, id DESC LIMIT 10)
       ORDER BY started_at DESC, id DESC`,
    ).all();
    const escalations = await listEscalated(env.DB, 50);
    return jsonResponse({ success: true, data: { cycles, escalations }, error: null });
  }

  // API: recent learning drafts with every verdict and its reason (feedback between rounds)
  if (method === "GET" && pathname === "/superai/api/learning/drafts") {
    const drafts = await listDraftHistory(env.DB, 30);
    return jsonResponse({ success: true, data: { drafts }, error: null });
  }

  // API: operator approval/rejection of escalated review loop
  const reviewMatch = /^\/superai\/api\/learning\/review\/(\d+)$/.exec(pathname);
  if (method === "POST" && reviewMatch !== null) {
    if (!isOperator(principal)) {
      return jsonResponse({ success: false, data: null, error: "forbidden_operator_only" }, 403);
    }
    const body = await parseJsonBody(request);
    if (body instanceof Response) return body;
    const decision = body.decision;
    if (decision !== "approved" && decision !== "rejected") {
      return jsonResponse({ success: false, data: null, error: "invalid_decision" }, 400);
    }
    const loopId = Number(reviewMatch[1]);
    const actor = principalLabel(principal);
    const updated = await env.DB.prepare(
      `UPDATE review_loops
       SET status = ?2,
           reviewers_json = json_insert(reviewers_json, '$[#]', ?3),
           updated_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
       WHERE id = ?1 AND status = 'escalated'
       RETURNING id, target_type, target_id, round, max_rounds, status, author_agent, reviewers_json`,
    )
      .bind(loopId, decision, actor)
      .first();
    if (updated === null) {
      return jsonResponse({ success: false, data: null, error: "not_found_or_not_escalated" }, 404);
    }
    log.info("superai.review.operator_decision", {
      loopId,
      decision,
      actorKind: principal.kind,
    });
    // A learning draft behind the loop is promoted (approved) or discarded (rejected) right away;
    // if promotion fails the decision stands and the cron cycle retries it.
    let settle: unknown;
    try {
      settle = await settleDraft({ env, proposeSkill: githubSkillProposer(env), logger: log }, reviewLoopFromRow(updated));
    } catch {
      settle = { outcome: "deferred", reason: "promotion failed; the next cycle retries it" };
    }
    return jsonResponse({
      success: true,
      data: { loop: updated, decidedBy: actor, decision, settle },
      error: null,
    });
  }

  // API: external sources
  if (method === "GET" && pathname === "/superai/api/sources") {
    const { results } = await env.DB.prepare(
      "SELECT id, name, url, kind, last_checked_at, enabled FROM external_sources ORDER BY id DESC LIMIT 100",
    ).all();
    return jsonResponse({ success: true, data: { sources: results }, error: null });
  }

  if (method === "POST" && pathname === "/superai/api/sources") {
    if (!isOperator(principal)) {
      return jsonResponse({ success: false, data: null, error: "forbidden_operator_only" }, 403);
    }
    const body = await parseJsonBody(request);
    if (body instanceof Response) return body;
    try {
      const source = await addExternalSource(env.DB, body);
      return jsonResponse({ success: true, data: { source }, error: null }, 201);
    } catch (error) {
      if (error instanceof ServiceError) {
        const status = error.code === "conflict" ? 409 : 400;
        return jsonResponse({ success: false, data: null, error: error.message }, status);
      }
      throw error;
    }
  }

  return jsonResponse({ success: false, data: null, error: "not_found" }, 404);
}
