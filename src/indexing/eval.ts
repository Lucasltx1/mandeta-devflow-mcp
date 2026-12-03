/**
 * vector_eval: compares the active and the candidate index on golden queries before a blue/green
 * promotion (docs/SPEC.md "Fluxo de revisão e entrega").
 *
 * A golden query names the files a good `repo-code` search must return. Per index and query:
 * - recall@k: share of the expected paths found among the top-k hits;
 * - reciprocal rank: 1 / rank of the first hit whose path is expected (0 if none).
 * The report averages both (recall@k, MRR) per index. Default queries live in the repository at
 * GOLDEN_QUERIES_PATH so they are reviewed like code.
 */
import { semanticSearch, SearchInputError, MAX_TOP_K, type CodeHit } from "./search";
import { ConfigError } from "../env";
import { activeTarget, inspectCandidate, type TargetEnv, type TargetName } from "./targets";

export const GOLDEN_QUERIES_PATH = "tests/fixtures/golden-queries.json";
/** Each query costs one embedding + one Vectorize query per index: keep a run well under limits. */
export const MAX_GOLDEN_QUERIES = 50;
const MAX_EXPECTED_PATHS = 20;
const DEFAULT_K = 5;

export interface GoldenQuery {
  readonly query: string;
  readonly expectedPaths: readonly string[];
}

export interface QueryScore {
  readonly query: string;
  readonly recall: number;
  readonly reciprocalRank: number;
  readonly topPaths: readonly string[];
}

export interface TargetReport {
  readonly target: TargetName;
  readonly model: string;
  readonly recallAtK: number;
  readonly mrr: number;
  readonly queries: readonly QueryScore[];
}

export interface EvalReport {
  readonly k: number;
  readonly queryCount: number;
  readonly active: TargetReport;
  readonly candidate: TargetReport | null;
  /** candidate − active, or null without a candidate. Positive = candidate is better. */
  readonly delta: { readonly recallAtK: number; readonly mrr: number } | null;
}

/** Accepts `[{query, expected_paths}]` or `{ queries: [...] }`; fails on anything malformed. */
export function parseGoldenQueries(raw: unknown): GoldenQuery[] {
  const list = Array.isArray(raw) ? raw : (raw as { queries?: unknown } | null)?.queries;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_GOLDEN_QUERIES) {
    throw new SearchInputError(`golden queries must be a non-empty list of at most ${MAX_GOLDEN_QUERIES} items`);
  }
  return list.map((item, i) => {
    const q = item as { query?: unknown; expected_paths?: unknown } | null;
    if (q === null || typeof q !== "object" || typeof q.query !== "string" || q.query.trim() === "") {
      throw new SearchInputError(`golden query ${i}: query must be a non-empty string`);
    }
    const paths = q.expected_paths;
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_EXPECTED_PATHS || !paths.every((p) => typeof p === "string" && p !== "")) {
      throw new SearchInputError(`golden query ${i}: expected_paths must list 1-${MAX_EXPECTED_PATHS} paths`);
    }
    return { query: q.query.trim(), expectedPaths: [...new Set(paths as string[])] };
  });
}

/** recall@k and reciprocal rank of one ranked hit list (paths in rank order, may repeat). */
export function scoreHits(hitPaths: readonly string[], expected: readonly string[], k: number): { recall: number; reciprocalRank: number } {
  const wanted = new Set(expected);
  const top = hitPaths.slice(0, k);
  const found = new Set(top.filter((p) => wanted.has(p)));
  const firstRank = top.findIndex((p) => wanted.has(p));
  return { recall: wanted.size === 0 ? 0 : found.size / wanted.size, reciprocalRank: firstRank === -1 ? 0 : 1 / (firstRank + 1) };
}

const mean = (values: readonly number[]): number => (values.length === 0 ? 0 : values.reduce((s, v) => s + v, 0) / values.length);
const round = (value: number): number => Math.round(value * 10_000) / 10_000;

async function evaluateTarget(env: { readonly AI: Ai } & TargetEnv, target: TargetName, model: string, queries: readonly GoldenQuery[], k: number): Promise<TargetReport> {
  const scores: QueryScore[] = [];
  for (const q of queries) {
    const hits = (await semanticSearch(env, { query: q.query, scope: "repo-code", topK: k, target })) as CodeHit[];
    const paths = hits.map((h) => h.path);
    const { recall, reciprocalRank } = scoreHits(paths, q.expectedPaths, k);
    scores.push({ query: q.query, recall: round(recall), reciprocalRank: round(reciprocalRank), topPaths: [...new Set(paths)] });
  }
  return { target, model, recallAtK: round(mean(scores.map((s) => s.recall))), mrr: round(mean(scores.map((s) => s.reciprocalRank))), queries: scores };
}

export async function vectorEval(
  env: { readonly AI: Ai } & TargetEnv,
  input: { k?: unknown; queries?: unknown },
  loadDefaultQueries: () => Promise<unknown>,
): Promise<EvalReport> {
  const k = input.k === undefined ? DEFAULT_K : input.k;
  if (typeof k !== "number" || !Number.isSafeInteger(k) || k < 1 || k > MAX_TOP_K) throw new SearchInputError(`k must be an integer between 1 and ${MAX_TOP_K}`);
  const queries = parseGoldenQueries(input.queries === undefined ? await loadDefaultQueries() : input.queries);

  const active = await evaluateTarget(env, "active", activeTarget(env).model, queries, k);
  // A bound but misconfigured candidate must fail loudly here, not silently evaluate only the active index.
  const { target: next, error: candidateError } = inspectCandidate(env);
  if (candidateError !== null) throw new ConfigError(candidateError);
  const candidate = next === null ? null : await evaluateTarget(env, "next", next.model, queries, k);
  const delta = candidate === null ? null : { recallAtK: round(candidate.recallAtK - active.recallAtK), mrr: round(candidate.mrr - active.mrr) };
  return { k, queryCount: queries.length, active, candidate, delta };
}
