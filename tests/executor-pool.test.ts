import { afterEach, expect, it } from "vitest";
import { pollExecutor, setAgentQuota } from "../src/services/rebalancer";
import { recoverExpiredLease } from "../src/services/lease-recovery";
import { createProject, projectStatus } from "../src/services/workflow";
import { harness } from "./fakes";
import { uniqueSlug } from "./helpers";

async function pool(count = 1) {
  const { env } = harness();
  const slug = uniqueSlug("rotation");
  const { project, tasks } = await createProject(env, {
    slug, name: slug,
    tasks: Array.from({ length: count }, (_, i) => ({
      title: "Task " + i, weight: "light", kind: "build", depends_on: i ? [i] : [],
    })),
  }, true);
  const poll = (family: string, register = false) => pollExecutor(env, slug, family, register);
  const owners = async () => (await projectStatus(env, slug)).tasks.map(t => t.assignee);
  return { env, poll, owners, project, id: tasks[0]!.id };
}

afterEach(async () => {
  for (const agent_id of ["claude", "codex"]) await setAgentQuota(harness().env, { agent_id, quota_status: "available" });
});

it("alternates equal-load sequential assignments and waits for dependencies", async () => {
  const { env, poll, owners, project } = await pool(30);
  await poll("claude", true);
  const order: (string | null)[] = [];
  for (let i = 0; i < 30; i++) {
    await poll("codex");
    const assigned = await owners();
    expect(assigned.slice(i + 1).every(a => a === null)).toBe(true);
    order.push(assigned[i]!);
    await env.DB.prepare("UPDATE tasks SET status = 'COMPLETE', updated_at = ? WHERE project_id = ? AND seq_num = ?")
      .bind(Date.now() + i, project.id, i + 1).run();
  }
  expect(order.filter(a => a === "claude")).toHaveLength(15);
  expect(order.every((a, i) => i === 0 || a !== order[i - 1])).toBe(true);
});

it("moves abandoned work once, even with concurrent polls, and preserves rework", async () => {
  const { env, poll, owners, id } = await pool();
  await poll("claude");
  await env.DB.prepare("UPDATE tasks SET updated_at = 1 WHERE id = ?").bind(id).run();
  await Promise.all([poll("codex"), poll("codex")]);
  expect(await owners()).toEqual(["codex"]);
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM task_handoffs WHERE task_id = ? AND from_agent = 'claude'").bind(id).first();
  expect(row?.n).toBe(1);
  await env.DB.prepare("UPDATE tasks SET updated_at = 1, pr_url = 'https://github.com/acme/app/pull/1' WHERE id = ?").bind(id).run();
  await poll("claude");
  expect(await owners()).toEqual(["codex"]);
});

it.each([true, false])("keeps expired rework with its branch owner (peer present: %s)", async (peer) => {
  const { env, poll, owners, id } = await pool();
  await poll("claude");
  if (peer) await poll("codex", true);
  await env.DB.prepare("UPDATE tasks SET pr_url = 'https://github.com/acme/app/pull/7', claimed_by = 'claude', status = 'IN_PROGRESS', lease_expires_at = 1 WHERE id = ?").bind(id).run();
  const recovery = await recoverExpiredLease(env, { taskId: id, holder: "claude", leaseExpiresAt: 1 }, Date.now());
  expect(recovery?.to).toBe("claude");
  expect((await poll("codex")).ready).toEqual([]);
  expect(await owners()).toEqual(["claude"]);
  await setAgentQuota(env, { agent_id: "claude", quota_status: "available" });
  expect((await poll("claude")).ready).toEqual([1]);
});

it("leaves an expired lease queued until another executor checks in", async () => {
  const { env, poll, owners, id } = await pool();
  await poll("claude");
  await env.DB.prepare("UPDATE tasks SET claimed_by = 'claude', status = 'IN_PROGRESS', lease_expires_at = 1 WHERE id = ?").bind(id).run();
  await recoverExpiredLease(env, { taskId: id, holder: "claude", leaseExpiresAt: 1 }, Date.now());
  expect(await owners()).toEqual([null]);
  expect((await poll("codex")).ready).toEqual([1]);
});
