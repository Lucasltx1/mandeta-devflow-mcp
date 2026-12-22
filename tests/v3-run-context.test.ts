/** The repository files a V3 run sends to the model (ADR-006, "Arquivos no prompt"). */
import { describe, expect, it, vi } from "vitest";
import type { IndexableFile } from "../src/github/client";
import { contextPaths, cutText, fileContext, MAX_CONTEXT_FILES, type FileReader } from "../src/services/run-context";

const encoder = new TextEncoder();
const size = (text: string) => encoder.encode(text).byteLength;
const file = (path: string, text: string): IndexableFile => ({ kind: "file", path, blobSha: "a", sizeBytes: size(text), bytes: encoder.encode(text) });
const reader = (files: Record<string, string>) =>
  vi.fn<FileReader>(async (path) => (files[path] === undefined ? { kind: "absent" } : file(path, files[path])));
const listed = (...paths: string[]) => paths.map((path) => ({ path, cited: false }));

describe("contextPaths", () => {
  it("takes the task's files first, then the paths in the text, once each", () => {
    expect(contextPaths(["docs/B.md", "README.md"], "Conferir `src/env.ts:12` e README.md, (wrangler.jsonc). Ver docs/B.md.")).toEqual([
      { path: "docs/B.md", cited: false }, { path: "README.md", cited: false },
      { path: "src/env.ts", cited: true }, { path: "wrangler.jsonc", cited: true },
    ]);
  });

  it("ignores links, versions and paths that leave the repository", () => {
    expect(contextPaths(["../secret.md", ""], "https://example.com/a/b.md v1.2.3 ../up.md src/ and tests")).toEqual([]);
  });
});

describe("cutText", () => {
  it("keeps the text that fits and otherwise ends at a line break", () => {
    expect(cutText("one\ntwo\n", 8)).toBe("one\ntwo\n");
    expect(cutText("one\ntwo\n", 6)).toBe("one\n");
  });

  it("never leaves half a character", () => {
    expect(cutText("ééé", 3)).toBe("é");
    expect(cutText("ééé", 0)).toBe("");
  });
});

describe("fileContext", () => {
  it("is empty when the task names no file", async () => {
    expect(await fileContext([], 10_000, reader({}))).toBe("");
  });

  it("shows whole files and says which ones do not exist yet", async () => {
    const text = await fileContext(listed("docs/new.md", "a.md", "blank.md"), 10_000, reader({ "a.md": "alpha\n", "blank.md": "" }));
    const tag = /<(file-[0-9a-f]{8}) /.exec(text)?.[1];
    expect(text).toBe([
      "## Files of the repository", `<${tag} path="docs/new.md" note="does not exist yet" />`,
      `<${tag} path="a.md">\nalpha\n</${tag}>`, `<${tag} path="blank.md" note="empty" />`,
    ].join("\n\n"));
  });

  it("drops a cited name that is no file of the repository", async () => {
    expect(await fileContext([{ path: "Node.js", cited: true }], 10_000, reader({}))).toBe("");
  });

  it.each([700, 1_000, 3_000, 9_999])("stays within %i bytes and gives the large file what the small one leaves", async (limit) => {
    const files = { "big.md": "linha é longa\n".repeat(2_000), "small.md": "short\n" };
    const text = await fileContext(listed("big.md", "small.md"), limit, reader(files));
    expect(size(text)).toBeLessThanOrEqual(limit);
    expect(size(text)).toBeGreaterThan(limit - 120);
    expect(text).toContain("short\n");
    expect(text).toMatch(/path="big\.md" note="cut: first \d+ of 30000 bytes">/);
  });

  it("stays within the limit when a cut file has no line break", async () => {
    const text = await fileContext(listed("a.md", "b.md"), 2_000, reader({ "a.md": "x".repeat(9_000), "b.md": "y".repeat(9_000) }));
    expect(size(text)).toBeLessThanOrEqual(2_000);
  });

  it("is empty when not even a header fits", async () => {
    expect(await fileContext(listed("a.md"), 40, reader({ "a.md": "alpha" }))).toBe("");
    expect(await fileContext(listed("a.md"), -2, reader({ "a.md": "alpha" }))).toBe("");
  });

  it("never downloads a secret file and hides a file with a credential", async () => {
    const read = reader({ ".env": "TOKEN=1", "notes.md": `key ghp_${"a".repeat(36)}` });
    const text = await fileContext(listed(".env", ".dev.vars", "notes.md"), 10_000, read);
    expect(read.mock.calls).toEqual([["notes.md"]]);
    expect(text).not.toMatch(/TOKEN|ghp_/);
    expect(text.match(/note="not available"/g)).toHaveLength(3);
  });

  it("does not show a symlink or a file that is too large", async () => {
    const read: FileReader = async (path) => (path === "link.md" ? { kind: "not_regular", mode: "120000" } : { kind: "too_large", sizeBytes: 9e9 });
    expect((await fileContext(listed("link.md", "huge.md"), 10_000, read)).match(/note="not available"/g)).toHaveLength(2);
  });

  it("limits the files and the GitHub requests", async () => {
    const many = Array.from({ length: MAX_CONTEXT_FILES + 2 }, (_, i) => `f${i}.md`);
    const read = reader({});
    expect((await fileContext(listed(...many), 10_000, read)).match(/left out: too many files/g)).toHaveLength(2);
    expect(read).toHaveBeenCalledTimes(MAX_CONTEXT_FILES);
    const deep = reader({});
    await fileContext(listed(...["a", "b", "c"].map((name) => `${"d/".repeat(18)}${name}.md`)), 10_000, deep);
    expect(deep).toHaveBeenCalledTimes(2);
  });

  it("fails when GitHub does not answer", async () => {
    await expect(fileContext(listed("a.md"), 10_000, async () => { throw new Error("GitHub 503"); })).rejects.toThrow("GitHub 503");
  });
});
