import { describe, expect, it } from "vitest";
import { MAX_LEADING_CHUNKS_PER_PATH, rankCodeHits } from "../src/indexing/ranking";

const hit = (path: string, score: number, startLine = 1) => ({ path, score, startLine });
const paths = (query: string, hits: ReturnType<typeof hit>[]): string[] => rankCodeHits(query, hits).map((h) => h.path);

describe("rankCodeHits", () => {
  it("puts source ahead of slightly closer plans, docs and tests", () => {
    const hits = [hit("docs/PLAN.md", 0.66), hit("pkg/tasks.json", 0.65), hit("tests/webhook.test.ts", 0.64), hit("src/webhook.ts", 0.61)];
    expect(paths("validar assinatura HMAC", hits)[0]).toBe("src/webhook.ts");
  });

  it("keeps a clearly closer document first", () => {
    expect(paths("rollback do índice", [hit("README.md", 0.75), hit("src/a.ts", 0.6)])).toEqual(["README.md", "src/a.ts"]);
  });

  it.each([
    ["testes do release gate", "tests/release-gate.test.ts"],
    ["test for file locks", "orchestrator/tests/test_locks.py"],
    ["decisão sobre orçamento", "docs/DECISIONS.md"],
    ["requisitos funcionais", "docs/SPEC.md"],
    ["agents runbook", "docs/RUNBOOK.md"],
  ])("does not demote what the query asks for: %s", (query, path) => {
    expect(paths(query, [hit(path, 0.62), hit("src/a.ts", 0.6)])[0]).toBe(path);
  });

  it("asking for tests still demotes documents, and the reverse", () => {
    expect(paths("testes de lock", [hit("docs/PLAN.md", 0.62), hit("src/a.ts", 0.6)])[0]).toBe("src/a.ts");
    expect(paths("documentação de lock", [hit("tests/a.test.ts", 0.62), hit("src/a.ts", 0.6)])[0]).toBe("src/a.ts");
  });

  it("a long task description that mentions tests and docs still prefers source", () => {
    const query = `Corrigir o lock. ${"Detalhes da tarefa. ".repeat(12)} Escrever testes e documentação.`;
    expect(paths(query, [hit("tests/a.test.ts", 0.62), hit("docs/SPEC.md", 0.61), hit("src/a.ts", 0.6)])[0]).toBe("src/a.ts");
  });

  it("words that only contain a keyword are not a request for it", () => {
    expect(paths("latest specialist contest", [hit("tests/a.test.ts", 0.62), hit("docs/SPEC.md", 0.61), hit("src/a.ts", 0.6)])[0]).toBe("src/a.ts");
  });

  it("moves extra chunks of one file after the other files, without dropping any", () => {
    const hits = [...[1, 2, 3, 4].map((line) => hit("src/big.ts", 0.7 - line / 100, line)), hit("src/small.ts", 0.6)];
    const ranked = rankCodeHits("q", hits);
    expect(ranked.slice(0, MAX_LEADING_CHUNKS_PER_PATH + 1).map((h) => h.path)).toEqual([...Array(MAX_LEADING_CHUNKS_PER_PATH).fill("src/big.ts"), "src/small.ts"]);
    expect(ranked).toHaveLength(hits.length);
  });

  it("keeps the original scores, does not change its input and accepts no hits", () => {
    const hits = [hit("docs/A.md", 0.62), hit("src/a.ts", 0.6)];
    expect(rankCodeHits("q", hits)).toEqual([hits[1], hits[0]]);
    expect(hits.map((h) => h.path)).toEqual(["docs/A.md", "src/a.ts"]);
    expect(rankCodeHits("q", [])).toEqual([]);
  });
});
