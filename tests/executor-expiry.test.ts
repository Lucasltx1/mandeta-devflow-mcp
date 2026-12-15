import { describe, expect, it } from "vitest";
import { liveProfiles, pollExecutor } from "../src/services/rebalancer";
import { createProject } from "../src/services/workflow";
import { harness } from "./fakes";
import { uniqueSlug } from "./helpers";

describe("executor presence expiry", () => {
  it("is live one millisecond before expiresAt and gone exactly at expiresAt", async () => {
    const { env } = harness();
    const slug = uniqueSlug("expiry");
    const { project } = await createProject(env, { slug, name: slug }, true);
    const { expiresAt } = await pollExecutor(env, slug, "codex", true);

    const before = await liveProfiles(env, project.id, expiresAt - 1);
    expect(before.map((p) => p.agentId)).toContain("codex");

    const atExpiry = await liveProfiles(env, project.id, expiresAt);
    expect(atExpiry).toEqual([]);
  });
});
