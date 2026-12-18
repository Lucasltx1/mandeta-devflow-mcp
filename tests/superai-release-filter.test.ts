/** Releases of a major line the repo does not declare are dropped before the Scout reads a feed. */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Completer } from "../src/superai/hermes";
import type { SourceChange } from "../src/superai/precheck";
import { isForeignRelease } from "../src/superai/repo-facts";
import { addExternalSource, summarizeChanges, withoutForeignReleases } from "../src/superai/scout";
import { uniqueSlug } from "./helpers";

const db = env.DB;
const MCP = "https://github.com/modelcontextprotocol/typescript-sdk/releases.atom";

const entry = (title: string) =>
  `<entry>\n<id>tag:github.com,2008:Repository/1/${title}</id>\n<title>${title}</title>\n<content type="html">notes for ${title}</content>\n</entry>`;
const feed = (...titles: string[]) => `<?xml version="1.0"?><feed><title>Release notes</title>${titles.map(entry).join("\n")}</feed>`;

function change(url: string, content: string, kind: "github_release" | "rss" = "github_release", id = 1): SourceChange {
  return { source: { id, name: "Releases", url, kind, enabled: true, lastEtag: null, lastHash: null, lastCheckedAt: null }, content, etag: null, hash: "c".repeat(64) };
}

describe("isForeignRelease", () => {
  it.each([
    ["1.32.3", MCP, false],
    ["2.6.0", MCP, true],
    ["v2.6.0", MCP, true],
    // The 2.x line ships under new package names: they still belong to the SDK's line.
    ["@modelcontextprotocol/server@2.6.0", MCP, true],
    ["@modelcontextprotocol/node@2.1.3", MCP, true],
    ["TypeScript 7.1.2", "https://github.com/microsoft/TypeScript/releases.atom", false],
    ["TypeScript 6.0.3", "https://github.com/microsoft/TypeScript/releases.atom", true],
    ["v5.1.2", "https://github.com/vitest-dev/vitest/releases.atom", true],
    ["v4.1.12", "https://github.com/vitest-dev/vitest/releases.atom", false],
    ["v4.6.7", "https://github.com/colinhacks/zod/releases.atom", false],
    ["wrangler@4.176.0", "https://github.com/cloudflare/workers-sdk/releases.atom", false],
    ["wrangler@5.0.0", "https://github.com/cloudflare/workers-sdk/releases.atom", true],
  ])("%s from %s -> %s", (title, url, expected) => {
    expect(isForeignRelease(title, url)).toBe(expected);
  });

  it.each([
    // Undeclared packages of a repo that does not share one line: no known mismatch, kept.
    ["miniflare@5.20261216.0", "https://github.com/cloudflare/workers-sdk/releases.atom"],
    ["vscode-typescript/v1.1.0", "https://github.com/microsoft/TypeScript/releases.atom"],
    ["workers-sdk-deployments/@cloudflare/playground-preview-worker/latest-attempt", "https://github.com/cloudflare/workers-sdk/releases.atom"],
    // A bare version from an unknown repo: nothing ties it to a declared package.
    ["2.0.0", "https://github.com/someone/else/releases.atom"],
    ["Release notes", MCP],
    ["", MCP],
  ])("keeps %s from %s", (title, url) => {
    expect(isForeignRelease(title, url)).toBe(false);
  });

  it("names a declared package even in a feed of another repo", () => {
    expect(isForeignRelease("zod@3.25.0", "https://github.com/someone/else/releases.atom")).toBe(true);
  });
});

describe("withoutForeignReleases", () => {
  it("drops foreign entries and keeps the feed header and the declared line", () => {
    const result = withoutForeignReleases(change(MCP, feed("1.32.3", "2.6.0", "@modelcontextprotocol/server@2.6.0")));
    expect(result).toMatchObject({ kept: 1, dropped: 2 });
    expect(result.content).toContain("<title>Release notes</title>");
    expect(result.content).toContain("notes for 1.32.3");
    expect(result.content).not.toContain("2.6.0");
  });

  it("leaves other source kinds untouched", () => {
    const content = feed("2.6.0");
    expect(withoutForeignReleases(change(MCP, content, "rss"))).toEqual({ content, kept: 0, dropped: 0 });
  });
});

describe("summarizeChanges with foreign releases", () => {
  async function storedChange(content: string): Promise<SourceChange> {
    const created = await addExternalSource(db, { name: "MCP releases", url: `${MCP}?t=${uniqueSlug("r")}`, kind: "github_release" });
    return change(created.url, content, "github_release", created.id as number);
  }

  function recordingLlm() {
    const prompts: string[] = [];
    const complete: Completer = async (_agent, request) => {
      prompts.push(request.messages.map((m) => m.content).join("\n"));
      return { text: JSON.stringify({ title: "SDK 1.32.3", summary: "Shorter validation errors.", relevant: true }), provider: "workers-ai", tokensUsed: 40 };
    };
    return { complete, prompts };
  }

  it("sends only the declared line to the model", async () => {
    const c = await storedChange(feed("2.6.0", "@modelcontextprotocol/client@2.6.0", "1.32.3"));
    const llm = recordingLlm();
    const result = await summarizeChanges({ db, complete: llm.complete }, "hermes", [c]);
    expect(result.summarized).toBe(1);
    expect(llm.prompts).toHaveLength(1);
    expect(llm.prompts[0]).toContain("notes for 1.32.3");
    expect(llm.prompts[0]).not.toContain("2.6.0");
  });

  it("makes no model call and marks the source seen when every release is foreign", async () => {
    const c = await storedChange(feed("2.6.0", "@modelcontextprotocol/server@2.6.0"));
    const llm = recordingLlm();
    const result = await summarizeChanges({ db, complete: llm.complete, now: () => 7 }, "hermes", [c]);
    expect(result).toMatchObject({ summarized: 1, irrelevant: 1, material: [], tokensUsed: 0 });
    expect(result.seen).toEqual([c]);
    expect(llm.prompts).toHaveLength(0);
    const stored = await db.prepare("SELECT last_hash, last_checked_at FROM external_sources WHERE id = ?1").bind(c.source.id).first();
    expect(stored).toEqual({ last_hash: "c".repeat(64), last_checked_at: 7 });
  });
});
