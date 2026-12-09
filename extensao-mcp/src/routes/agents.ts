import { isAdmin, unauthorized } from "../services/auth.ts";
import { effectiveQuota, quotaPeriod, recordQuotaHistory, type Clock } from "../services/quota.ts";
import { normalizeFamily } from "../services/router.ts";
import type { AgentRow, WorkerEnv } from "../types";

export function serializeAgent(row: AgentRow, period: string) {
  const { quota_period, ...agent } = row;
  return {
    ...agent, used_quota: effectiveQuota(row, period),
    specialties: JSON.parse(row.specialties), active: row.active === 1,
  };
}

// Statuses in which an agent is still bound to a task as implementer or reviewer.
// Changing its family then would break the cross-family pair already recorded.
const IN_PROGRESS = "'pending', 'assigned', 'review_pending', 'in_review'";

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isQuota(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isDispatchUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  // Check the authority as written as well, including empty userinfo.
  const authority = /^https:\/\/([^/?#\\]+)/i.exec(value)?.[1];
  if (!authority || authority.includes("@")) return false;
  try {
    const url = new URL(value);
    const hostname = url.hostname.replace(/\.$/, "");
    return url.protocol === "https:" && !url.username && !url.password &&
      hostname !== "localhost" && !hostname.endsWith(".localhost") &&
      !hostname.startsWith("[") && !/^\d+(\.\d+){3}$/.test(hostname);
  } catch {
    return false;
  }
}

export async function handleAgents(request: Request, env: WorkerEnv, clock?: Clock): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
  }

  if (!isAdmin(request, env)) return unauthorized();

  if (request.method === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM agents ORDER BY id").all<AgentRow>();
    const period = quotaPeriod(clock);
    return Response.json(results.map((row) => serializeAgent(row, period)));
  }

  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ error: "Expected a JSON object" }, { status: 400 });
  }

  const { id, name, family, specialties, max_weight, daily_quota, used_quota, active, dispatch_url } =
    body as Record<string, unknown>;
  if (dispatch_url !== undefined && dispatch_url !== null && !isDispatchUrl(dispatch_url)) {
    return Response.json({ error: "Invalid dispatch_url" }, { status: 400 });
  }
  if (!isNonEmptyString(id) || !isNonEmptyString(family) ||
      (name !== undefined && !isNonEmptyString(name)) ||
      !Array.isArray(specialties) || !specialties.every(isNonEmptyString) ||
      (max_weight !== "light" && max_weight !== "heavy") || !isQuota(daily_quota) ||
      (used_quota !== undefined && !isQuota(used_quota)) ||
      (active !== undefined && typeof active !== "boolean")) {
    return Response.json({ error: "Invalid agent fields" }, { status: 400 });
  }

  const activeFlag = active === undefined ? null : Number(active);
  const period = quotaPeriod(clock);
  // Normalizing the stored family must use normalizeFamily, not SQLite lower() (ASCII only).
  // The write below only treats it as "unchanged" if the row still holds the value read here,
  // so a concurrent change falls through to the task check instead of slipping past it.
  const current = await env.DB.prepare("SELECT family FROM agents WHERE id = ?").bind(id)
    .first<{ family: string }>();
  const upsert = env.DB.prepare(`
    INSERT INTO agents (id, name, family, specialties, max_weight, daily_quota, used_quota, active, quota_period,
                        dispatch_url)
    VALUES (?1, COALESCE(?2, ?1), ?3, ?4, ?5, ?6, COALESCE(?7, 0), COALESCE(?8, 1), ?9, ?12)
    ON CONFLICT(id) DO UPDATE SET
      name = COALESCE(?2, agents.name),
      family = excluded.family,
      specialties = excluded.specialties,
      max_weight = excluded.max_weight,
      daily_quota = excluded.daily_quota,
      used_quota = CASE WHEN ?7 IS NOT NULL AND (agents.quota_period IS NULL OR agents.quota_period <= ?9)
                        THEN ?7 ELSE agents.used_quota END,
      quota_period = CASE WHEN ?7 IS NOT NULL AND (agents.quota_period IS NULL OR agents.quota_period <= ?9)
                          THEN ?9 ELSE agents.quota_period END,
      active = COALESCE(?8, agents.active),
      dispatch_url = CASE WHEN ?13 = 1 THEN excluded.dispatch_url ELSE agents.dispatch_url END
    -- The guard runs inside the upsert, so no task can be linked between check and write.
    -- Unchanged if the row already holds the canonical value, or still holds the legacy
    -- value read above whose normalizeFamily form equals the requested one.
    WHERE agents.family = excluded.family
      OR (agents.family = ?10 AND ?11 = excluded.family)
      OR NOT EXISTS (
        SELECT 1 FROM tasks
        WHERE status IN (${IN_PROGRESS}) AND (assignee_id = agents.id OR reviewer_id = agents.id)
      )
    RETURNING *
  `).bind(id, name ?? null, normalizeFamily(family), JSON.stringify(specialties), max_weight,
    daily_quota, used_quota ?? null, activeFlag, period,
    current?.family ?? null, current ? normalizeFamily(current.family) : null,
    dispatch_url ?? null, Number(dispatch_url !== undefined));
  // The history row is written in the same transaction, and only if the upsert wrote.
  const [saved] = await env.DB.batch([upsert, recordQuotaHistory(env.DB, id, period)]);
  const row = (saved.results as AgentRow[] | undefined)?.[0] ?? null;

  if (!row) {
    // Inserts always return a row, so an empty result is an update the guard refused.
    const exists = await env.DB.prepare("SELECT 1 FROM agents WHERE id = ?").bind(id).first();
    if (exists) {
      return Response.json({ error: "Agent family cannot change while it has tasks in progress" }, { status: 409 });
    }
    return Response.json({ error: "Agent could not be saved" }, { status: 500 });
  }
  return Response.json(serializeAgent(row, period));
}
