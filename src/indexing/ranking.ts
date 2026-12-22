/**
 * Query-time order of `repo-code` hits. Plans, reports and tests describe a feature in the same
 * words as the query, so by cosine alone they outrank the file that implements it. Nothing here
 * changes the index: vectors and stored metadata stay as they are.
 *
 * Tuned on 2026-12-22 against the top 50 of the production index for 30 queries (code, docs and
 * tests). A stronger weight gains little on code and starts hiding documents people ask for.
 */

const DEMOTED_WEIGHT = 0.9;
/** Chunks of one file that may lead; the others go after every other file's. */
export const MAX_LEADING_CHUNKS_PER_PATH = 2;
/** Longer text is a task description (get_context_pack), which mentions tests and docs in passing. */
const MAX_INTENT_QUERY_CHARS = 200;

const TEST_PATH_RE = /(^|\/)tests?\/|\.(test|spec)\.[cm]?[jt]sx?$/i;
const DOC_PATH_RE = /\.(md|mdx|markdown)$|(^|\/)tasks\.json$/i;
// Matched against the query without accents.
const ASKS_TESTS_RE = /\b(tests?|testes?)\b/i;
const ASKS_DOCS_RE = /\b(docs?|documentacao|documentation|readme|runbook|adrs?|spec|requisitos?|requirements?|decisao|decisoes|decisions?)\b/i;

interface RankableHit {
  readonly path: string;
  readonly score: number;
}

function pathWeight(query: string): (path: string) => number {
  const intent = query.length > MAX_INTENT_QUERY_CHARS ? "" : query.normalize("NFD").replace(/\p{M}/gu, "");
  const tests = ASKS_TESTS_RE.test(intent) ? 1 : DEMOTED_WEIGHT;
  const docs = ASKS_DOCS_RE.test(intent) ? 1 : DEMOTED_WEIGHT;
  return (path) => (TEST_PATH_RE.test(path) ? tests : DOC_PATH_RE.test(path) ? docs : 1);
}

/** Reorders hits, best first. Every hit is kept, with its original cosine `score`. */
export function rankCodeHits<T extends RankableHit>(query: string, hits: readonly T[]): T[] {
  const weight = pathWeight(query);
  const ordered = hits
    .map((hit) => ({ hit, rank: hit.score * weight(hit.path) }))
    .sort((a, b) => b.rank - a.rank)
    .map(({ hit }) => hit);

  const perPath = new Map<string, number>();
  const leading: T[] = [];
  const extra: T[] = [];
  for (const hit of ordered) {
    const seen = perPath.get(hit.path) ?? 0;
    perPath.set(hit.path, seen + 1);
    (seen < MAX_LEADING_CHUNKS_PER_PATH ? leading : extra).push(hit);
  }
  return [...leading, ...extra];
}
