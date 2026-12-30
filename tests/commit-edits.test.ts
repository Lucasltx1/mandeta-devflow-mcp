/** commit_files with edits: only the requested text changes, or nothing is written (automacao-mcp-trocas-pontuais). */
import { describe, expect, it } from "vitest";
import { GitHubClient, MAX_COMMIT_FILE_BYTES } from "../src/github/client";
import { applyTextEdits, MAX_EDITS_PER_FILE } from "../src/github/text-edits";
import type { FileChange } from "../src/github/types";

const githubEnv = { GITHUB_TOKEN: "t".repeat(40), GITHUB_REPO_OWNER: "owner", GITHUB_REPO_NAME: "repo", GITHUB_DEFAULT_BRANCH: "main" };
const HEAD = "1".repeat(40);
const encoder = new TextEncoder();
const base64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));

interface Entry { bytes: Uint8Array; mode?: string; type?: string; size?: number }
interface TreeWrite { base_tree: string; tree: { path: string; mode: string; content?: string; sha?: null }[] }

/** A repository at HEAD, directories included, that records what is written. */
function repo(files: Record<string, string | Entry>) {
  const entries = Object.entries(files).map(([path, file], i) => ({
    path, sha: `b${i}`, mode: "100644", type: "blob", ...(typeof file === "string" ? { bytes: encoder.encode(file) } : file),
  }));
  const trees: TreeWrite[] = [], writes: string[] = [], reads: string[] = [];
  /** Lists directory `dir`; subtrees are named by their own path. */
  const list = (dir: string) => {
    const inside = entries.filter((e) => e.path.startsWith(dir)).map((e) => ({ ...e, rest: e.path.slice(dir.length) }));
    const dirs = [...new Set(inside.filter((e) => e.rest.includes("/")).map((e) => e.rest.split("/")[0]!))];
    return [
      ...dirs.map((name) => ({ path: name, mode: "040000", type: "tree", sha: `dir:${dir}${name}/` })),
      ...inside.filter((e) => !e.rest.includes("/")).map((e) => ({ path: e.rest, mode: e.mode, type: e.type, sha: e.sha, size: e.size ?? e.bytes.length })),
    ];
  };
  const client = new GitHubClient(githubEnv, {
    fetcher: async (input, init) => {
      const request = new Request(input as RequestInfo, init);
      const path = decodeURIComponent(new URL(request.url).pathname).replace("/repos/owner/repo", "");
      (request.method === "GET" ? reads : writes).push(`${request.method} ${path}`);
      if (path === "") return Response.json({ default_branch: "main" });
      if (path.startsWith("/git/ref/heads/")) return Response.json({ object: { sha: HEAD } });
      if (path === `/git/commits/${HEAD}`) return Response.json({ tree: { sha: "root" } });
      if (path === `/git/trees/${HEAD}`) return Response.json({ truncated: false, tree: list("") });
      if (path.startsWith("/git/trees/dir:")) return Response.json({ truncated: false, tree: list(path.slice("/git/trees/dir:".length)) });
      const blob = entries.find((e) => path === `/git/blobs/${e.sha}`);
      if (blob !== undefined) return Response.json({ encoding: "base64", content: base64(blob.bytes) });
      if (path === "/git/trees") {
        trees.push(await request.json<TreeWrite>());
        return Response.json({ sha: "newtree" });
      }
      if (path === "/git/commits") return Response.json({ sha: "2".repeat(40), html_url: "" });
      if (path.startsWith("/git/refs/heads/")) return Response.json({});
      return Response.json({ message: "Not Found" }, { status: 404 });
    },
  });
  const commit = (...changes: FileChange[]) => client.commitFiles({ branch: "feature/x", message: "x", files: changes });
  return { client, commit, trees, writes, reads };
}
const edit = (path: string, oldText: string, newText: string): FileChange => ({ path, edits: [{ oldText, newText }] });

describe("applyTextEdits", () => {
  it("applies the edits in order, each on the result of the previous one", () => {
    expect(applyTextEdits("a", "one two", [{ oldText: "one", newText: "1" }, { oldText: "1 two", newText: "done" }])).toBe("done");
  });

  it("treats replacement patterns as plain text and deletes with an empty new text", () => {
    expect(applyTextEdits("a", "x = OLD;", [{ oldText: "OLD", newText: "$& $1 $$ $`" }])).toBe("x = $& $1 $$ $`;");
    expect(applyTextEdits("a", "keep drop keep2", [{ oldText: " drop", newText: "" }])).toBe("keep keep2");
  });

  it.each([
    ["missing text", "abc", "zzz", /edit 1 of 'a': old_text not found/],
    ["repeated text", "ab ab ab", "ab", /edit 1 of 'a': old_text occurs 3 times/],
    ["overlapping text", "aaa", "aa", /occurs 2 times/],
    ["empty text", "abc", "", /must not be empty/],
    ["LF sent for a CRLF file", "a\r\nb", "a\nb", /not found/],
  ])("refuses %s", (_name, original, oldText, message) => {
    expect(() => applyTextEdits("a", original, [{ oldText, newText: "new" }])).toThrow(message);
  });

  it("names the failing edit without quoting the file or the edit", () => {
    const attempt = () => applyTextEdits("a", "secret-in-file", [{ oldText: "in", newText: "IN" }, { oldText: "secret-in-edit", newText: "" }]);
    expect(attempt).toThrow(/^edit 2 of 'a'/);
    expect(attempt).not.toThrow(/secret/);
  });

  it("refuses edits that change nothing and lists out of range", () => {
    expect(() => applyTextEdits("a", "abc", [{ oldText: "b", newText: "b" }])).toThrow(/change nothing/);
    expect(() => applyTextEdits("a", "abc", [])).toThrow(/1-100/);
    expect(() => applyTextEdits("a", "abc", Array.from({ length: MAX_EDITS_PER_FILE + 1 }, () => ({ oldText: "a", newText: "a" })))).toThrow(/1-100/);
  });
});

describe("commitFiles with edits", () => {
  it.each([
    ["LF", "um\nação\nfim\n"],
    ["CRLF and mixed endings", "um\r\nação\nfim\r\n"],
    ["a byte order mark", "\uFEFFum\nação\n"],
    ["no final newline", "um\nação"],
    ["emoji", "um 🚀\nação 🚀"],
  ])("keeps everything else in a file with %s", async (_name, text) => {
    const { commit, trees } = repo({ "docs/deep/a.md": text });
    await commit(edit("docs/deep/a.md", "ação", "reação"));
    expect(trees).toEqual([{ base_tree: "root", tree: [{ path: "docs/deep/a.md", mode: "100644", type: "blob", content: text.replace("ação", "reação") }] }]);
  });

  it("changes one line of a long file and nothing else", async () => {
    const lines = Array.from({ length: 5_000 }, (_, i) => `linha ${i} é única`);
    const { commit, trees } = repo({ "a.md": lines.join("\n") });
    await commit(edit("a.md", "linha 2500 é única", "trocada"));
    expect(trees[0]!.tree[0]!.content!.split("\n")).toEqual(lines.map((line, i) => (i === 2_500 ? "trocada" : line)));
  });

  it("reads at the branch head it commits on and keeps an executable's mode", async () => {
    const { commit, trees, reads } = repo({ "run.sh": { bytes: encoder.encode("echo a\n"), mode: "100755" } });
    expect(await commit(edit("run.sh", "echo a", "echo b"))).toMatchObject({ parentSha: HEAD, filesChanged: 1 });
    expect(reads).toContain(`GET /git/trees/${HEAD}`);
    expect(trees[0]!.tree[0]!.mode).toBe("100755");
  });

  it("commits edits, content and deletions together", async () => {
    const { commit, trees } = repo({ "a.md": "a", "old.md": "x" });
    await commit(edit("a.md", "a", "b"), { path: "new.md", content: "n" }, { path: "old.md", delete: true });
    expect(trees[0]!.tree.map(({ path, content, sha }) => ({ path, content, sha }))).toEqual([
      { path: "a.md", content: "b", sha: undefined }, { path: "new.md", content: "n", sha: undefined }, { path: "old.md", content: undefined, sha: null },
    ]);
  });

  it.each<[string, Entry | string | null, RegExp]>([
    ["a missing file", null, /does not exist on the branch/],
    ["a symlink", { bytes: encoder.encode("abc"), mode: "120000" }, /not a regular file/],
    ["a submodule", { bytes: encoder.encode("abc"), mode: "160000", type: "commit" }, /not a regular file/],
    ["a binary file", { bytes: new Uint8Array([97, 0, 98]) }, /binary/],
    ["invalid UTF-8", { bytes: new Uint8Array([97, 0xff, 98]) }, /not valid UTF-8/],
    ["a file above the limit", { bytes: encoder.encode("abc"), size: MAX_COMMIT_FILE_BYTES + 1 }, /exceeds/],
    ["text that occurs twice", "a a", /occurs 2 times/],
  ])("refuses %s and writes nothing, not even the other files", async (_name, file, message) => {
    const { commit, writes } = repo(file === null ? {} : { "t.md": file });
    await expect(commit({ path: "ok.md", content: "ok" }, edit("t.md", "a", "b"))).rejects.toThrow(message);
    expect(writes).toEqual([]);
  });

  it("refuses a result above the limit, repeated and protected paths", async () => {
    const { commit, writes } = repo({ "a.md": "abc" });
    await expect(commit(edit("a.md", "b", "x".repeat(MAX_COMMIT_FILE_BYTES)))).rejects.toThrow(/exceeds/);
    await expect(commit(edit("a.md", "a", "b"), edit("a.md", "b", "c"))).rejects.toThrow(/duplicate path/);
    await expect(commit(edit(".github/workflows/ci.yml", "a", "b"))).rejects.toThrow(/under \.github\//);
    expect(writes).toEqual([]);
  });

  // Workers Free allows 50 subrequests per invocation; past it the platform cuts the commit midway.
  it("fits the largest accepted batch in the platform's request limit and refuses a larger one before reading", async () => {
    // 5 files at 6 reads and one at 3 use the 33 allowed; one more file at the root needs 2.
    const paths = [...Array.from({ length: 5 }, (_, i) => `a/b/c/d/f${i}.md`), "src/x.ts", "root.md"];
    const files = Object.fromEntries(paths.map((path) => [path, "old"]));
    const accepted = repo(files);
    const { commitSha } = await accepted.commit(...paths.slice(0, 6).map((path) => edit(path, "old", "new")));
    await accepted.client.commitDiff(commitSha);
    expect(accepted.trees[0]!.tree).toHaveLength(6);
    expect(accepted.reads.length + accepted.writes.length).toBe(40);

    const refused = repo(files);
    await expect(refused.commit(...paths.map((path) => edit(path, "old", "new")))).rejects.toThrow(/need 35 GitHub reads and a commit may use 33/);
    expect(refused.writes).toEqual([]);
    expect(refused.reads.filter((read) => read.includes("/git/"))).toEqual([]);
  });

  it("counts only edited files, so a commit with many whole files still works", async () => {
    const { commit, trees } = repo({ "a.md": "old" });
    await commit(edit("a.md", "old", "new"), ...Array.from({ length: 60 }, (_, i) => ({ path: `a/b/c/n${i}.md`, content: "x" })));
    expect(trees[0]!.tree).toHaveLength(61);
  });

  it("honours expectedHeadSha before reading the file", async () => {
    const { client, writes, reads } = repo({ "a.md": "abc" });
    await expect(client.commitFiles({ branch: "feature/x", message: "x", expectedHeadSha: "9".repeat(40), files: [edit("a.md", "a", "b")] })).rejects.toThrow(/moved/);
    expect(writes).toEqual([]);
    expect(reads.some((read) => read.includes("/git/trees/"))).toBe(false);
  });
});
