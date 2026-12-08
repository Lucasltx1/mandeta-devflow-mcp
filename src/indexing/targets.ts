/**
 * Vector index targets for blue/green changes (docs/SPEC.md "Fluxo de revisão e entrega").
 *
 * - `active`: binding VECTORIZE, embedding model EMBEDDING_MODEL (default bge-m3), bookkeeping in
 *   D1 `indexed_files`. Serves every search.
 * - `next` (candidate, optional): binding VECTORIZE_NEXT, model EMBEDDING_MODEL_NEXT (default: the
 *   active model), bookkeeping in `indexed_files_next`. Exists only while a change to the index
 *   (model, dimensions, metadata) is being validated; it is written alongside the active index and
 *   promoted by a reviewed PR that swaps the bindings.
 */
import { ConfigError } from "../env";
import { logger } from "../logger";
import { SearchInputError } from "./search";

export type TargetName = "active" | "next";

/** Workers AI embedding models this server accepts, with their output dimensions. */
export const EMBEDDING_MODELS: Readonly<Record<string, number>> = {
  "@cf/baai/bge-m3": 1024,
  "@cf/baai/bge-large-en-v1.5": 1024,
  "@cf/baai/bge-base-en-v1.5": 768,
  "@cf/baai/bge-small-en-v1.5": 384,
};
export const DEFAULT_EMBEDDING_MODEL = "@cf/baai/bge-m3";

/** Fixed table names (never built from input). */
const TABLES = { active: "indexed_files", next: "indexed_files_next" } as const;
/** blob_sha prefix of a row whose path is leased by a writer (path-lease.ts): never a real blob. */
export const PENDING_PREFIX = "pending:";
/** Any blob_sha starting with this is a write in flight, also the tokenless 'pending' of older rows. */
export const PENDING_MARK = "pending";
export type IndexedFilesTable = (typeof TABLES)[TargetName];

export interface TargetEnv {
  readonly VECTORIZE: VectorizeIndex;
  readonly VECTORIZE_NEXT?: VectorizeIndex;
  readonly EMBEDDING_MODEL?: string;
  readonly EMBEDDING_MODEL_NEXT?: string;
}

export interface VectorTarget {
  readonly name: TargetName;
  readonly index: VectorizeIndex;
  readonly model: string;
  readonly dimensions: number;
  readonly table: IndexedFilesTable;
}

function resolveModel(value: string | undefined, fallback: string, varName: string): { model: string; dimensions: number } {
  const model = value === undefined || value.trim() === "" ? fallback : value.trim();
  const dimensions = EMBEDDING_MODELS[model];
  if (dimensions === undefined) throw new ConfigError(`${varName} '${model}' is not a supported embedding model`);
  return { model, dimensions };
}

export function activeTarget(env: TargetEnv): VectorTarget {
  const { model, dimensions } = resolveModel(env.EMBEDDING_MODEL, DEFAULT_EMBEDDING_MODEL, "EMBEDDING_MODEL");
  return { name: "active", index: env.VECTORIZE, model, dimensions, table: TABLES.active };
}

const log = logger.child({ component: "index.targets" });

/** The candidate index (null when VECTORIZE_NEXT is not bound). Throws ConfigError if misconfigured. */
function resolveNextTarget(env: TargetEnv): VectorTarget | null {
  if (env.VECTORIZE_NEXT === undefined) return null;
  const active = activeTarget(env);
  const { model, dimensions } = resolveModel(env.EMBEDDING_MODEL_NEXT, active.model, "EMBEDDING_MODEL_NEXT");
  return { name: "next", index: env.VECTORIZE_NEXT, model, dimensions, table: TABLES.next };
}

/** Candidate state for status reports: the target, or the configuration error that disables it. */
export function inspectCandidate(env: TargetEnv): { target: VectorTarget | null; error: string | null } {
  try {
    return { target: resolveNextTarget(env), error: null };
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return { target: null, error: error.message };
  }
}

/**
 * The candidate for side writes (indexing, memories): a misconfigured candidate is logged and
 * treated as absent, so it can never break the active index.
 */
export function nextTarget(env: TargetEnv): VectorTarget | null {
  const { target, error } = inspectCandidate(env);
  if (error !== null) log.error("index.candidate_misconfigured", { error });
  return target;
}

/** Explicit target selection (search, reindex, eval): a misconfigured candidate is an error. */
export function getTarget(env: TargetEnv, name: TargetName): VectorTarget {
  if (name === "active") return activeTarget(env);
  const next = resolveNextTarget(env);
  if (next === null) throw new SearchInputError("there is no candidate index (VECTORIZE_NEXT is not bound)");
  return next;
}

/** Every index a write must reach: the active one, plus the candidate while it exists. */
export function writeTargets(env: TargetEnv): VectorTarget[] {
  const next = nextTarget(env);
  return next === null ? [activeTarget(env)] : [activeTarget(env), next];
}

export function parseTargetName(value: unknown): TargetName {
  if (value === undefined || value === null || value === "active") return "active";
  if (value === "next") return "next";
  throw new SearchInputError("target must be active or next");
}
