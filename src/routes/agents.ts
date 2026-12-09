import { normalizeFamily } from "../services/router.ts";
import type { AgentRow, WorkerEnv } from "../types";

export function serializeAgent(row: AgentRow) {
  return { ...row, specialties: JSON.parse(row.specialties), active: row.active === 1 };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isQuota(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export async function handleAgents(request: Request, env: WorkerEnv): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
  }

  if (!env.ADMIN_TOKEN || request.headers.get("Authorization") !== `Bearer ${env.ADMIN_TOKEN}`) {
    return Response.json({ error: "Unauthorized" }, {
      status: 401,
      headers: { "WWW-Authenticate": "Bearer" },
    });
  }

  if (request.method === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM agents ORDER BY id").all<AgentRow>();
    return Response.json(results.map(serializeAgent));
  }

  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ error: "Expected a JSON object" }, { status: 400 });
  }

  const { id, name, family, specialties, max_weight, daily_quota, used_quota, active } =
    body as Record<string, unknown>;
  if (!isNonEmptyString(id) || !isNonEmptyString(family) ||
      (name !== undefined && !isNonEmptyString(name)) ||
      !Array.isArray(specialties) || !specialties.every(isNonEmptyString) ||
      (max_weight !== "light" && max_weight !== "heavy") || !isQuota(daily_quota) ||
      (used_quota !== undefined && !isQuota(used_quota)) ||
      (active !== undefined && typeof active !== "boolean")) {
    return Response.json({ error: "Invalid agent fields" }, { status: 400 });
  }

  const activeFlag = active === undefined ? null : Number(active);
  const row = await env.DB.prepare(`
    INSERT INTO agents (id, name, family, specialties, max_weight, daily_quota, used_quota, active)
    VALUES (?1, COALESCE(?2, ?1), ?3, ?4, ?5, ?6, COALESCE(?7, 0), COALESCE(?8, 1))
    ON CONFLICT(id) DO UPDATE SET
      name = COALESCE(?2, agents.name),
      family = excluded.family,
      specialties = excluded.specialties,
      max_weight = excluded.max_weight,
      daily_quota = excluded.daily_quota,
      used_quota = COALESCE(?7, agents.used_quota),
      active = COALESCE(?8, agents.active)
    RETURNING *
  `).bind(id, name ?? null, normalizeFamily(family), JSON.stringify(specialties), max_weight,
    daily_quota, used_quota ?? null, activeFlag).first<AgentRow>();

  if (!row) {
    return Response.json({ error: "Agent could not be saved" }, { status: 500 });
  }
  return Response.json(serializeAgent(row));
}
