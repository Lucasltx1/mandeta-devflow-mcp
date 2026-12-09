import type { WorkerEnv } from "../types.ts";

const encoder = new TextEncoder();

// Compares every byte regardless of where the first difference is, so the time
// taken does not reveal how much of the token a caller guessed right.
function constantTimeEqual(a: string, b: string): boolean {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  }
  return diff === 0;
}

/** True only for `Authorization: Bearer <ADMIN_TOKEN>`; closed when no token is configured. */
export function isAdmin(request: Request, env: WorkerEnv): boolean {
  const token = env.ADMIN_TOKEN;
  if (!token) return false;
  return constantTimeEqual(request.headers.get("Authorization") ?? "", `Bearer ${token}`);
}

export function unauthorized(): Response {
  return Response.json({ error: "Unauthorized" }, {
    status: 401,
    headers: { "WWW-Authenticate": "Bearer" },
  });
}
