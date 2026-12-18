/**
 * Near-duplicate checks for what Hermes learns, with the same embedding model as the memory
 * search (bge-m3). The memory search only sees promoted memories, so two drafts that say the same
 * thing in other words ("Update wrangler to 4.176.0 for ..." twice) both reached promotion; and a
 * reviewer repeating the same reason round after round meant the author had nothing to add.
 *
 * Embedding failures are logged and reported as `null`: callers then fall back to the exact-title
 * check, so a Workers AI outage degrades deduplication instead of stopping the learning cycle.
 */
import { embedTexts } from "../indexing/search";
import type { Logger } from "../logger";

/**
 * Cosine at or above which two learning titles say the same thing. Measured on bge-m3 title
 * embeddings of the 24 production drafts (2026-12-18): the known duplicate pairs scored 0.962,
 * 0.876, 0.840, 0.825 and 0.777; the closest distinct pair scored 0.801. 0.82 catches four of the
 * five with no false positive, but the gap to 0.801 is thin and the sample small: re-check it from
 * the logged `superai.idle_learning.near_duplicate` scores once there are more drafts.
 */
export const NEAR_DUPLICATE_SCORE = 0.82;
/** Cosine at or above which two reviewer reasons ask for the same missing thing. */
export const SAME_REASON_SCORE = 0.88;

export function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/** Embeddings for `texts`, or null when the model fails (logged). */
export async function embedOrNull(env: { readonly AI: Ai }, texts: readonly string[], log: Logger, purpose: string): Promise<number[][] | null> {
  if (texts.length === 0) return [];
  try {
    return await embedTexts(env, texts);
  } catch (error) {
    log.warn("superai.similarity.embed_failed", { purpose, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/** Highest cosine between `vector` and any of `others`, with its index (-1 when `others` is empty). */
export function closest(vector: readonly number[], others: readonly (readonly number[])[]): { readonly score: number; readonly index: number } {
  let best = { score: 0, index: -1 };
  others.forEach((other, index) => {
    const score = cosine(vector, other);
    if (score > best.score) best = { score, index };
  });
  return best;
}
