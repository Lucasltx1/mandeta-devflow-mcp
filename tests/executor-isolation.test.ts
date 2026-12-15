import { describe, expect, it } from "vitest";
import { liveProfiles, pollExecutor } from "../src/services/rebalancer";
import { createProject, projectStatus } from "../src/services/workflow";
import { harness } from "./fakes";
import { uniqueSlug } from "./helpers";

const work = [{ title: "Work", kind: "build" as const, weight: "light" as const }];

describe("executor project isolation", () => {
  it("does not expose a runner registered on one project to another project", async () => {
    const { env } = harness();
    const firstSlug = uniqueSlug("iso-a");
    const secondSlug = uniqueSlug("iso-b");
    const first = await createProject(env, { slug: firstSlug, name: firstSlug, tasks: work }, true);
    const second = await createProject(env, { slug: secondSlug, name: secondSlug, tasks: work }, true);

    await pollExecutor(env, firstSlug, "codex", true);

    const firstLive = await liveProfiles(env, first.project.id);
    expect(firstLive.map((p) => p.agentId)).toContain("codex");
    expect(await liveProfiles(env, second.project.id)).toEqual([]);

    const status = await projectStatus(env, secondSlug);
    const task = status.tasks.find((t) => t.seq === 1);
    expect(task?.assignee ?? null).toBeNull();
    expect(task?.claimedBy ?? null).toBeNull();
  });
});
