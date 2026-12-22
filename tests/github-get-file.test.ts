/**
 * get_file returns the file's exact text. Agents send it back through commit_files, which replaces
 * the whole file, so a lost newline becomes an unrequested change (PR #235).
 */
import { describe, expect, it } from "vitest";
import { GitHubClient, MAX_SLICE_LINES, sliceLines } from "../src/github/client";

const githubEnv = {
  GITHUB_TOKEN: "t".repeat(40),
  GITHUB_REPO_OWNER: "owner",
  GITHUB_REPO_NAME: "repo",
  GITHUB_DEFAULT_BRANCH: "main",
};

function clientFor(text: string): GitHubClient {
  const bytes = new TextEncoder().encode(text);
  const content = btoa(String.fromCharCode(...bytes));
  return new GitHubClient(githubEnv, {
    fetcher: async () => Response.json({ type: "file", sha: "a".repeat(40), size: bytes.length, encoding: "base64", content }),
  });
}

describe("get_file content", () => {
  it.each([
    ["a final newline", "a\nb\n"],
    ["no final newline", "a\nb"],
    ["blank lines at the end", "a\n\n\n"],
    ["CRLF line endings", "a\r\nb\r\n"],
    ["mixed line endings", "a\r\nb\nc"],
    ["a byte order mark", "\uFEFFa\n"],
    ["accents", "ação\n"],
    ["only a newline", "\n"],
    ["nothing", ""],
  ])("is identical to a file with %s", async (_name, text) => {
    expect((await clientFor(text).getFile("docs/a.md", { ref: "main" })).content).toBe(text);
  });
});

describe("sliceLines", () => {
  it("counts lines without counting the final newline as one more", () => {
    expect(sliceLines("a\nb\n")).toMatchObject({ start: 1, end: 2, total: 2 });
    expect(sliceLines("a\nb")).toMatchObject({ start: 1, end: 2, total: 2 });
    expect(sliceLines("")).toMatchObject({ start: 1, end: 1, total: 1 });
  });

  it("returns ranges that join back into the original text", () => {
    const text = "a\r\nb\nc\n\nd\n";
    expect(sliceLines(text, 2, 3).content).toBe("b\nc\n");
    expect(sliceLines(text, 1, 2).content + sliceLines(text, 3).content).toBe(text);
  });

  it("caps a slice, and the next range continues it without loss", () => {
    const text = "x\n".repeat(MAX_SLICE_LINES + 1);
    const first = sliceLines(text);
    expect(first).toMatchObject({ end: MAX_SLICE_LINES, total: MAX_SLICE_LINES + 1 });
    expect(first.content + sliceLines(text, first.end + 1).content).toBe(text);
  });

  it("refuses ranges outside the file", () => {
    expect(() => sliceLines("a\n", 2, 3)).toThrow("beyond the end");
    expect(() => sliceLines("a\nb\n", 2, 1)).toThrow("endLine must be >= startLine");
  });
});
