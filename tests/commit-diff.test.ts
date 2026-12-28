/** commit_files reports what each file lost, so a dropped line is visible right after the commit (PR #260). */
import { describe, expect, it } from "vitest";
import { GitHubClient } from "../src/github/client";
import { MAX_REMOVED_LINE_CHARS, MAX_REMOVED_LINES, summarizeCommitFiles, type GitHubCommitFile } from "../src/github/commit-diff";

const file = (over: Partial<GitHubCommitFile> = {}): GitHubCommitFile => ({ filename: "README.md", status: "modified", additions: 0, deletions: 0, ...over });

describe("summarizeCommitFiles", () => {
  it("shows the existing line that a rewrite dropped next to the requested change", () => {
    const patch = "@@ -20,4 +20,5 @@ How it works\n - `POST /run`\n+- After a timeout\n - The proxy\n-- Every MCP `POST` body is inspected\n+\n   - the handshake";
    expect(summarizeCommitFiles([file({ additions: 2, deletions: 1, patch })])).toEqual([
      {
        path: "README.md",
        status: "modified",
        additions: 2,
        deletions: 1,
        removedLines: ["- Every MCP `POST` body is inspected"],
        removedLinesTruncated: false,
      },
    ]);
  });

  it("keeps removed lines that are blank or look like a diff header, and ignores the no-newline marker", () => {
    const patch = "@@ -1,3 +1 @@\n-\n--- a/x\n-last\n\\ No newline at end of file\n+last";
    expect(summarizeCommitFiles([file({ additions: 1, deletions: 3, patch })])[0]).toMatchObject({ removedLines: ["", "-- a/x", "last"], removedLinesTruncated: false });
  });

  it("reports no removed line for an added file", () => {
    expect(summarizeCommitFiles([file({ status: "added", additions: 1, patch: "@@ -0,0 +1 @@\n+a" })])[0]).toMatchObject({ removedLines: [], removedLinesTruncated: false });
  });

  it("does not list the text of a deleted file, and names the source of a renamed one", () => {
    const [deleted, renamed] = summarizeCommitFiles([
      file({ status: "removed", deletions: 1, patch: "@@ -1 +0,0 @@\n-a" }),
      file({ status: "renamed", filename: "b.md", previous_filename: "a.md" }),
    ]);
    expect(deleted).toMatchObject({ deletions: 1, removedLines: [], removedLinesTruncated: false });
    expect(renamed).toMatchObject({ path: "b.md", previousPath: "a.md" });
  });

  it("says that lines are missing when GitHub sends no patch", () => {
    expect(summarizeCommitFiles([file({ deletions: 4 })])[0]).toMatchObject({ deletions: 4, removedLines: [], removedLinesTruncated: true });
  });

  it("limits the lines of the whole commit and the length of each one, keeping the counts", () => {
    const removed = (n: number, line = "x") => file({ deletions: n, patch: `@@ @@\n${Array.from({ length: n }, () => `-${line}`).join("\n")}` });
    const [first, second] = summarizeCommitFiles([removed(MAX_REMOVED_LINES - 1), removed(3)]);
    expect(first).toMatchObject({ removedLinesTruncated: false });
    expect(second).toMatchObject({ deletions: 3, removedLines: ["x"], removedLinesTruncated: true });
    const long = summarizeCommitFiles([removed(1, "y".repeat(MAX_REMOVED_LINE_CHARS + 1))])[0]?.removedLines[0];
    expect(long).toBe(`${"y".repeat(MAX_REMOVED_LINE_CHARS)}…`);
  });
});

describe("GitHubClient.commitDiff", () => {
  const SHA = "e".repeat(40);
  const env = { GITHUB_TOKEN: "t".repeat(40), GITHUB_REPO_OWNER: "acme", GITHUB_REPO_NAME: "app", GITHUB_DEFAULT_BRANCH: "main" };

  it("reads the commit it was given", async () => {
    const urls: string[] = [];
    const client = new GitHubClient(env, { fetcher: async (input) => (urls.push(String(input)), Response.json({ files: [file()] })) });
    expect((await client.commitDiff(SHA)).diff).toHaveLength(1);
    expect(urls).toEqual([`https://api.github.com/repos/acme/app/commits/${SHA}`]);
  });

  it.each<[string, () => Promise<Response>]>([
    ["an error status", async () => new Response("{}", { status: 404 })],
    ["a rate limit", async () => new Response("{}", { status: 429, headers: { "retry-after": "60" } })],
    ["a network failure", async () => Promise.reject(new TypeError("network"))],
    ["a reply without files", async () => Response.json({})],
  ])("does not fail the applied commit on %s", async (_name, fetcher) => {
    const out = await new GitHubClient(env, { fetcher }).commitDiff(SHA);
    expect(out.diff).toBeNull();
    expect(out.diffError).toMatch(/commit was applied.*do not commit again/);
  });
});
