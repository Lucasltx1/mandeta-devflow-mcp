/**
 * LLM-free pre-check for the super-ai cycle (super-ai-model task 3).
 *
 * Decides whether a cycle has work before any token is spent:
 *   - ready tasks assigned to the agent in this MCP's own D1 (PENDING, every dependency COMPLETE);
 *   - external sources whose content changed, detected with a conditional GET (ETag) and a
 *     sha256 of the body.
 * Nothing here calls a model. A changed source is reported with its new ETag/hash but is NOT marked
 * as seen: the Scout calls `markSourceSeen` only after it summarized the change, so a failed
 * summary is retried later instead of being lost. A source whose summaries are not usable waits
 * longer after each one (`recordUnusableSummary`) and is not fetched meanwhile.
 *
 * Fetch safety: https only, public host names only (no IP literals, localhost or internal
 * suffixes), redirects followed by hand and re-validated at every hop, bounded time and size
 * (a feed over the size limit keeps only its newest complete entries, see readBounded).
 */
import { invalid } from "../services/errors";
import { externalSourceFromRow, httpsUrl, type ExternalSource } from "./models";

export const MAX_SOURCES_PER_CYCLE = 20;
export const MAX_BODY_BYTES = 512 * 1024;
export const FETCH_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
/**
 * Sent on every source request. Workers' fetch sends no User-Agent, and hosts such as GitHub
 * refuse requests without one, so every source failed and no cycle ever learned. Generic on
 * purpose: it names the client, not the operator or the deployment.
 */
export const SOURCE_USER_AGENT = "devflow-superai-scout/1.0";
const MAX_READY_TASKS = 20;
/**
 * Wait after an unusable summary: 1 h, doubled at each consecutive one, at most a day. Every attempt
 * costs about 4,500 tokens, so retrying in each cycle spent the whole daily budget on one source.
 */
const SUMMARY_RETRY_MS = 60 * 60 * 1000;
const MAX_SUMMARY_RETRY_MS = 24 * SUMMARY_RETRY_MS;
/** Doublings that already pass the maximum; keeps the shift in SQL small. */
const MAX_SUMMARY_DOUBLINGS = 5;
const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".intranet", ".lan", ".home.arpa", ".corp"];
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export type Fetcher = (input: string, init: RequestInit) => Promise<Response>;

export interface ReadyTask {
  readonly projectId: number;
  readonly seq: number;
}

export interface SourceChange {
  readonly source: ExternalSource & { readonly id: number };
  readonly content: string;
  readonly etag: string | null;
  readonly hash: string;
}

export interface SourceFailure {
  readonly sourceId: number;
  readonly reason: string;
}

export interface PrecheckResult {
  readonly action: "task" | "learn" | "noop";
  readonly readyTasks: readonly ReadyTask[];
  readonly changes: readonly SourceChange[];
  readonly failures: readonly SourceFailure[];
}

export class SourceFetchError extends Error {
  override readonly name = "SourceFetchError";
}

/**
 * Throws unless `url` is https on a public host name. Cloudflare Workers cannot reach private
 * networks, but an IP literal or internal name in a source is still refused: it is never a
 * legitimate public feed, and the rule keeps the code safe if it ever runs elsewhere.
 */
export function assertPublicHttpsUrl(url: string): URL {
  httpsUrl(url);
  const parsed = new URL(url);
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[") || host.includes(":") || IPV4_RE.test(host)) throw invalid("url must use a host name, not an IP address");
  if (host === "localhost" || !host.includes(".") || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw invalid("url must point to a public host");
  }
  if (parsed.port !== "" && parsed.port !== "443") throw invalid("url must use the default https port");
  return parsed;
}

/** Ready tasks of `agent` (or its subagents) whose dependencies are all COMPLETE. */
export async function readyTasksFor(db: D1Database, agent: string): Promise<ReadyTask[]> {
  const { results } = await db
    .prepare(
      `SELECT t.project_id AS projectId, t.seq_num AS seq FROM tasks t
       WHERE t.status = 'PENDING'
         AND (t.assignee = ?1 OR substr(t.assignee, 1, length(?1) + 1) IN (?1 || ':', ?1 || '.'))
         AND NOT EXISTS (
           SELECT 1 FROM json_each(t.depends_on_json) d
           LEFT JOIN tasks u ON u.project_id = t.project_id AND u.seq_num = d.value
           WHERE u.status IS NULL OR u.status <> 'COMPLETE')
       ORDER BY t.updated_at, t.id LIMIT ?2`,
    )
    .bind(agent, MAX_READY_TASKS)
    .all<ReadyTask>();
  return results;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Source kinds that are feeds: newest entry first, so their first entries carry the news. */
const FEED_KINDS: ReadonlySet<ExternalSource["kind"]> = new Set(["rss", "github_release"]);
const ENTRY_END_RE = /<\/(?:item|entry)>/g;

/**
 * Reads the body within MAX_BODY_BYTES. A larger `docs` body is refused instead of truncated (its
 * hash would lie). A larger feed keeps only its first bytes, cut after the last complete entry:
 * feeds list the newest entry first, so a new entry still changes the hash, while old entries past
 * the limit are ignored. The cut is made on the same first bytes every time, whatever the chunking,
 * so an unchanged feed keeps its hash. A feed with no complete entry in those bytes is refused.
 */
async function readBounded(response: Response, kind: ExternalSource["kind"]): Promise<string> {
  const isFeed = FEED_KINDS.has(kind);
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (!isFeed && declared > MAX_BODY_BYTES) {
    await response.body?.cancel();
    throw new SourceFetchError("body too large");
  }
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.byteLength > MAX_BODY_BYTES) {
      await reader.cancel();
      if (!isFeed) throw new SourceFetchError("body too large");
      chunks.push(value.subarray(0, MAX_BODY_BYTES - total));
      total = MAX_BODY_BYTES;
      truncated = true;
      break;
    }
    total += value.byteLength;
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(bytes);
  return truncated ? lastCompleteEntries(text) : text;
}

/** The text up to the end of its last complete `<item>` or `<entry>`. */
function lastCompleteEntries(text: string): string {
  let end = -1;
  for (const match of text.matchAll(ENTRY_END_RE)) end = match.index + match[0].length;
  if (end === -1) throw new SourceFetchError("body too large");
  return text.slice(0, end);
}

/** Conditional GET with hand-followed redirects; each hop must pass assertPublicHttpsUrl. */
async function conditionalGet(fetcher: Fetcher, url: string, etag: string | null): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    try {
      assertPublicHttpsUrl(current);
    } catch {
      throw new SourceFetchError(hop === 0 ? "url not allowed" : "redirect to a host that is not allowed");
    }
    let response: Response;
    try {
      response = await fetcher(current, {
        method: "GET",
        headers: {
          accept: "application/rss+xml, application/atom+xml, application/json, text/*",
          "user-agent": SOURCE_USER_AGENT,
          ...(etag === null ? {} : { "if-none-match": etag }),
        },
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch {
      throw new SourceFetchError("unreachable or timed out");
    }
    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (location === null) throw new SourceFetchError("redirect without location");
      try {
        current = new URL(location, current).toString();
      } catch {
        throw new SourceFetchError("redirect to a malformed url");
      }
      continue;
    }
    return response;
  }
  throw new SourceFetchError("too many redirects");
}

/**
 * Checks one source. Returns the change when the body hash differs from the stored one, null when
 * unchanged (304 or same hash). Never writes the new ETag/hash; see markSourceSeen.
 */
export async function checkSource(fetcher: Fetcher, source: ExternalSource & { readonly id: number }): Promise<SourceChange | null> {
  const response = await conditionalGet(fetcher, source.url, source.lastEtag);
  if (response.status === 304) {
    await response.body?.cancel();
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new SourceFetchError(`answered ${response.status}`);
  }
  const content = await readBounded(response, source.kind);
  const hash = await sha256Hex(content);
  if (hash === source.lastHash) return null;
  const etag = response.headers.get("etag");
  // Blank or oversized ETags are dropped: the model refuses a blank one and the column caps it at 512.
  const usableEtag = etag !== null && etag.trim() !== "" && etag.length <= 512 ? etag : null;
  return Object.freeze({ source, content, etag: usableEtag, hash });
}

/** Records that a source was looked at (always) without touching its ETag/hash. */
export async function touchSource(db: D1Database, id: number, now: number): Promise<void> {
  await db.prepare("UPDATE external_sources SET last_checked_at = ?2 WHERE id = ?1").bind(id, now).run();
}

/** Stores the ETag/hash of a change once it has been processed, and forgets earlier unusable summaries. */
export async function markSourceSeen(db: D1Database, change: SourceChange, now: number): Promise<void> {
  await db
    .prepare("UPDATE external_sources SET last_etag = ?2, last_hash = ?3, last_checked_at = ?4, summary_failures = 0, summary_retry_at = NULL WHERE id = ?1")
    .bind(change.source.id, change.etag, change.hash, now)
    .run();
}

export interface SummaryBackoff {
  readonly failures: number;
  readonly retryAt: number;
}

/**
 * Makes a source wait before its next summary. New content does not shorten the wait: a page that
 * changes on every request would never wait. Null when the source no longer exists.
 */
export async function recordUnusableSummary(db: D1Database, id: number, now: number): Promise<SummaryBackoff | null> {
  return db
    .prepare(
      `UPDATE external_sources
       SET summary_failures = summary_failures + 1,
           summary_retry_at = ?2 + min(?4, ?3 * (1 << min(summary_failures, ?5)))
       WHERE id = ?1 RETURNING summary_failures AS failures, summary_retry_at AS retryAt`,
    )
    .bind(id, now, SUMMARY_RETRY_MS, MAX_SUMMARY_RETRY_MS, MAX_SUMMARY_DOUBLINGS)
    .first<SummaryBackoff>();
}

/** Enabled sources not waiting after an unusable summary, least recently checked first, bounded per cycle. */
export async function dueSources(db: D1Database, now: number, limit = MAX_SOURCES_PER_CYCLE): Promise<(ExternalSource & { readonly id: number })[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM external_sources WHERE enabled = 1 AND (summary_retry_at IS NULL OR summary_retry_at <= ?1)
       ORDER BY last_checked_at IS NOT NULL, last_checked_at, id LIMIT ?2`,
    )
    .bind(now, limit)
    .all();
  return results.map((row) => externalSourceFromRow(row as Record<string, unknown>) as ExternalSource & { readonly id: number });
}

export interface PrecheckDeps {
  readonly db: D1Database;
  readonly fetcher?: Fetcher;
  readonly now?: () => number;
}

/** The whole pre-check: tasks first (they win), then sources. No model is called. */
export async function precheck(deps: PrecheckDeps, agent: string): Promise<PrecheckResult> {
  const now = deps.now ?? Date.now;
  const fetcher = deps.fetcher ?? ((input, init) => fetch(input, init));
  const readyTasks = await readyTasksFor(deps.db, agent);
  const changes: SourceChange[] = [];
  const failures: SourceFailure[] = [];
  for (const source of await dueSources(deps.db, now())) {
    try {
      const change = await checkSource(fetcher, source);
      if (change !== null) changes.push(change);
    } catch (error) {
      if (!(error instanceof SourceFetchError)) throw error;
      failures.push({ sourceId: source.id, reason: error.message });
    }
    await touchSource(deps.db, source.id, now());
  }
  const action = readyTasks.length > 0 ? "task" : changes.length > 0 ? "learn" : "noop";
  return Object.freeze({ action, readyTasks, changes, failures });
}
