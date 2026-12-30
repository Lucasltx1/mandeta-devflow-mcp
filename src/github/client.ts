/**
 * GitHub REST / Git Data API client for the single configured repository.
 *
 * - Reads: tree, file (with line slice), code search, commits, pull requests, PR diff.
 * - Writes: branch, batch commit (Git Data API), pull request, PR comment.
 * - Guardrail: every write refuses the default branch, checked against BOTH the configured
 *   GITHUB_DEFAULT_BRANCH and the repository's actual default branch reported by the API.
 * - Rate limits surface as GitHubRateLimitError (with resetAt); the token never appears in errors/logs.
 */
import { requireSecret, requireVar } from "../env";
import { logger } from "../logger";
import { summarizeCommitFiles, type GitHubCommitFile } from "./commit-diff";
import { applyTextEdits, decodeEditable } from "./text-edits";
import {
  GitHubApiError,
  GitHubInputError,
  GitHubRateLimitError,
  ProtectedBranchError,
  type BranchResult,
  type CodeSearchHit,
  type CommentResult,
  type CommitDiff,
  type CommitFilesInput,
  type CommitResult,
  type CommitSummary,
  type TextEdit,
  type FileSlice,
  type GitHubEnv,
  type PrDiff,
  type PullRequestResult,
  type PullRequestSummary,
  type TreeEntry,
  type TreeResult,
} from "./types";

const API_BASE = "https://api.github.com";
const API_VERSION = "2022-11-28";
const USER_AGENT = "mandeta-devflow-mcp";
const REQUEST_TIMEOUT_MS = 15_000;
const RETRYABLE_STATUSES = new Set([502, 503, 504]);

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_SLICE_LINES = 2_000;
export const DEFAULT_DIFF_MAX_BYTES = 200 * 1024;
export const MAX_COMMIT_FILES = 100;
/**
 * GitHub calls one commit may spend reading the files it edits (see indexableFileRequests). Workers Free
 * allows 50 subrequests per invocation, and in production up to 40 planned calls passed at once (see
 * GITHUB_CALLS_PER_MESSAGE). The commit itself takes 7: repository, branch, parent commit, new tree,
 * new commit, branch update and diff.
 */
export const MAX_EDIT_READ_REQUESTS = 33;
/** GET retries one commit may spend, its diff included: with the 40 planned calls, never past the 50 allowed. */
export const MAX_COMMIT_RETRIES = 10;
export const MAX_COMMIT_FILE_BYTES = 1024 * 1024;
export const MAX_COMMIT_TOTAL_BYTES = 5 * 1024 * 1024;
const MAX_PATH_LENGTH = 1_024;
const MAX_TEXT_BODY = 65_536;
const SHA_RE = /^[0-9a-f]{40}$/i;

const log = logger.child({ component: "github" });
const encoder = new TextEncoder();

// ---------------------------------------------------------------------------------------------
// Validation helpers (pure, exported for tests)
// ---------------------------------------------------------------------------------------------

/** Repo-relative path: no leading `/`, no `.`/`..` segments, no `.git/`, no control chars. */
/**
 * Free-form PR comments (the comment_pr tool) may not carry a review verdict: the release gate trusts
 * the Worker's comments, so verdicts come only from review_task and review_skill, which check who
 * reviews. NFKC and the removal of format characters (zero-width, bidi) keep the marker from hiding.
 */
export function assertNoReviewVerdict(body: string): void {
  const folded = body.normalize("NFKC").replace(/\p{Cf}/gu, "");
  if (/devflow-(?:postmerge-)?review\s*:/i.test(folded)) {
    throw new GitHubInputError("comment_pr cannot post a devflow-review verdict; use review_task or review_skill");
  }
  if (/devflow-recovery\s*:/i.test(folded)) {
    throw new GitHubInputError("comment_pr cannot post a devflow-recovery verdict; only the operator can authorize recovery");
  }
}

/** Workflows run with the repository secrets on pull requests: agents may not write them. */
const PROTECTED_WRITE_PREFIX = ".github";

export function validateRepoPath(raw: unknown): string {
  if (typeof raw !== "string") throw new GitHubInputError("path must be a string");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw new GitHubInputError("path contains control characters");
  const segments = raw.trim().replace(/\\/g, "/").split("/").filter((s) => s !== "");
  if (segments.length === 0) throw new GitHubInputError("path must not be empty");
  if (segments.some((s) => s === "." || s === "..")) throw new GitHubInputError("path must not contain '.' or '..'");
  if (segments[0]?.toLowerCase() === ".git") throw new GitHubInputError("path must not target .git/");
  const path = segments.join("/");
  if (path.length > MAX_PATH_LENGTH) throw new GitHubInputError("path is too long");
  return path;
}

/** Strips `refs/heads/` and validates against git's check-ref-format rules. */
export function validateBranchName(raw: unknown): string {
  if (typeof raw !== "string") throw new GitHubInputError("branch must be a string");
  const name = raw.trim().replace(/^refs\/heads\//, "");
  const invalid =
    name === "" ||
    name.length > 255 ||
    name === "@" ||
    /[\u0000- \u007f~^:?*[\\]/.test(name) ||
    name.includes("..") ||
    name.includes("@{") ||
    name.includes("//") ||
    name.startsWith("/") ||
    name.startsWith("-") ||
    name.endsWith("/") ||
    name.endsWith(".") ||
    name.endsWith(".lock") ||
    name.split("/").some((part) => part.startsWith("."));
  if (invalid) throw new GitHubInputError(`invalid branch name '${name}'`);
  return name;
}

/** Highest page list_pull_requests accepts (and therefore ever points to). */
export const MAX_PR_PAGE = 1000;
const COMMENTS_PER_PAGE = 100;
/** listPrComments reads at most this many pages (1000 comments). */
const MAX_COMMENT_PAGES = 10;

export interface PrComment {
  readonly body: string;
  readonly url: string;
  readonly authorAssociation: string;
  readonly updatedAt: string;
}

function validatePositiveInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new GitHubInputError(`${field} must be a positive integer`);
  }
  return value;
}

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  return Math.min(validatePositiveInt(value, "limit"), max);
}

function validateText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "") throw new GitHubInputError(`${field} must not be empty`);
  if (value.length > max) throw new GitHubInputError(`${field} exceeds ${max} characters`);
  return value;
}

/** Removes repo/org/user qualifiers so a search can never escape the configured repository. */
export function sanitizeSearchQuery(raw: unknown): string {
  if (typeof raw !== "string") throw new GitHubInputError("query must be a string");
  const query = raw.replace(/\b(repo|org|user):\S+/gi, " ").replace(/\s+/g, " ").trim();
  if (query === "" || query.length > 256) throw new GitHubInputError("query must have 1-256 characters");
  return query;
}

/** Git modes of regular files; symlinks (120000) and submodules (160000) are never indexed. */
const REGULAR_FILE_MODES: ReadonlySet<string> = new Set(["100644", "100755"]);

interface GitTreeEntry {
  readonly path: string;
  readonly mode: string;
  readonly type: string;
  readonly sha: string;
  readonly size?: number;
}

/** What the indexer may read at a path, resolved from the commit's Git tree (never the Contents API). */
export type IndexableFile =
  | { readonly kind: "file"; readonly path: string; readonly blobSha: string; readonly sizeBytes: number; readonly bytes: Uint8Array }
  | { readonly kind: "absent" }
  | { readonly kind: "not_regular"; readonly mode: string }
  | { readonly kind: "too_large"; readonly sizeBytes: number };

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

function assertCommitSize(files: readonly { readonly path: string; readonly content: string }[]): void {
  let totalBytes = 0;
  for (const { path, content } of files) {
    const size = encoder.encode(content).length;
    if (size > MAX_COMMIT_FILE_BYTES) throw new GitHubInputError(`'${path}' exceeds ${MAX_COMMIT_FILE_BYTES} bytes`);
    totalBytes += size;
  }
  if (totalBytes > MAX_COMMIT_TOTAL_BYTES) throw new GitHubInputError(`commit exceeds ${MAX_COMMIT_TOTAL_BYTES} bytes`);
}

function decodeBase64(b64: string): Uint8Array {
  const binary = atob(b64.replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Returns the inclusive 1-based slice of lines, capped at MAX_SLICE_LINES. Each line keeps its own
 * terminator, so the content is the exact text and consecutive slices join without loss: agents
 * send it back through commit_files, which replaces the whole file.
 */
export function sliceLines(
  text: string,
  startLine?: number,
  endLine?: number,
): { start: number; end: number; total: number; content: string } {
  const lines = text.split(/(?<=\n)/);
  const total = lines.length;
  const start = startLine === undefined ? 1 : validatePositiveInt(startLine, "startLine");
  const requestedEnd = endLine === undefined ? total : validatePositiveInt(endLine, "endLine");
  if (requestedEnd < start) throw new GitHubInputError("endLine must be >= startLine");
  if (start > total) throw new GitHubInputError(`startLine ${start} is beyond the end of the file (${total} lines)`);
  const end = Math.min(requestedEnd, total, start + MAX_SLICE_LINES - 1);
  return { start, end, total, content: lines.slice(start - 1, end).join("") };
}

// ---------------------------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------------------------

interface RequestOptions {
  readonly query?: Readonly<Record<string, string | number | undefined>>;
  readonly body?: unknown;
  readonly accept?: string;
  readonly text?: boolean;
}

export interface GitHubClientOptions {
  readonly fetcher?: typeof fetch;
}

/** GitHub calls getIndexableFile and editFile make for `path`: one tree listing per path segment, plus the blob. */
export function indexableFileRequests(path: string): number {
  return path.split("/").length + 1;
}

export class GitHubClient {
  private readonly token: string;
  private readonly owner: string;
  private readonly repo: string;
  private readonly configuredDefaultBranch: string;
  private readonly fetcher: typeof fetch;
  private repoDefaultBranch: string | null = null;
  /** GET retries left for this client. Unlimited until commitFiles sets it; a client serves one invocation. */
  private retriesLeft = Number.POSITIVE_INFINITY;

  constructor(env: GitHubEnv, options: GitHubClientOptions = {}) {
    this.token = requireSecret(env, "GITHUB_TOKEN");
    this.owner = requireVar(env, "GITHUB_REPO_OWNER");
    this.repo = requireVar(env, "GITHUB_REPO_NAME");
    this.configuredDefaultBranch = validateBranchName(requireVar(env, "GITHUB_DEFAULT_BRANCH"));
    // Never store the global fetch as a method: workerd throws "Illegal invocation" when it is
    // called with `this` bound to another object. Resolve it at call time instead.
    this.fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
  }

  get fullName(): string {
    return `${this.owner}/${this.repo}`;
  }

  // ------------------------------------------------------------------ transport

  private async request<T>(method: string, endpoint: string, options: RequestOptions = {}): Promise<T> {
    const url = new URL(`${API_BASE}${endpoint}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = {
      Accept: options.accept ?? "application/vnd.github+json",
      Authorization: `Bearer ${this.token}`,
      "User-Agent": USER_AGENT,
      "X-GitHub-Api-Version": API_VERSION,
    };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const init: RequestInit = {
      method,
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    };

    const maxAttempts = method === "GET" ? 2 : 1;
    for (let attempt = 1; ; attempt++) {
      const response = await this.fetcher(url.toString(), { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (response.ok) {
        if (response.status === 204) return undefined as T;
        return (options.text === true ? await response.text() : await response.json()) as T;
      }
      if (RETRYABLE_STATUSES.has(response.status) && attempt < maxAttempts && this.retriesLeft > 0) {
        this.retriesLeft -= 1;
        log.warn("github.retry", { method, endpoint, status: response.status });
        continue;
      }
      throw await this.toError(response, method, endpoint);
    }
  }

  private async toError(response: Response, method: string, endpoint: string): Promise<GitHubApiError> {
    const remaining = response.headers.get("x-ratelimit-remaining");
    const retryAfter = response.headers.get("retry-after");
    if ((response.status === 403 || response.status === 429) && (remaining === "0" || retryAfter !== null)) {
      const reset = Number(response.headers.get("x-ratelimit-reset"));
      const resetAt =
        retryAfter !== null && Number.isFinite(Number(retryAfter))
          ? Date.now() + Number(retryAfter) * 1000
          : Number.isFinite(reset) && reset > 0
            ? reset * 1000
            : Date.now() + 60_000;
      log.warn("github.rate_limited", { method, endpoint, status: response.status, resetAt });
      return new GitHubRateLimitError(response.status, endpoint, resetAt);
    }
    let message = `GitHub API ${method} ${endpoint} failed with HTTP ${response.status}`;
    try {
      const body = (await response.json()) as { message?: unknown };
      if (typeof body.message === "string") message = `${message}: ${body.message.slice(0, 300)}`;
    } catch {
      // non-JSON error body; keep the generic message
    }
    log.warn("github.api_error", { method, endpoint, status: response.status });
    return new GitHubApiError(response.status, message, endpoint);
  }

  private repoPath(suffix: string): string {
    return `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}${suffix}`;
  }

  // ------------------------------------------------------------------ guardrail

  /** The repository's real default branch (cached per client). */
  async getDefaultBranch(): Promise<string> {
    if (this.repoDefaultBranch === null) {
      const repo = await this.request<{ default_branch: string }>("GET", this.repoPath(""));
      this.repoDefaultBranch = repo.default_branch;
    }
    return this.repoDefaultBranch;
  }

  /** Throws ProtectedBranchError when `branch` is the configured or the actual default branch. */
  async assertWritableBranch(rawBranch: unknown): Promise<string> {
    const branch = validateBranchName(rawBranch);
    const protectedNames = [this.configuredDefaultBranch, await this.getDefaultBranch()].map((b) => b.toLowerCase());
    if (protectedNames.includes(branch.toLowerCase())) {
      log.warn("github.protected_branch_write_blocked", { branch });
      throw new ProtectedBranchError(branch);
    }
    return branch;
  }

  // ------------------------------------------------------------------ reads

  async getTree(options: { ref?: string; path?: string; recursive?: boolean } = {}): Promise<TreeResult> {
    const ref = options.ref ?? (await this.getDefaultBranch());
    const prefix = options.path === undefined || options.path.trim() === "" ? null : validateRepoPath(options.path);
    const tree = await this.request<{
      sha: string;
      truncated: boolean;
      tree: { path: string; type: TreeEntry["type"]; sha: string; size?: number }[];
    }>("GET", this.repoPath(`/git/trees/${encodePath(ref)}`), {
      query: { recursive: options.recursive === false ? undefined : 1 },
    });
    const entries = tree.tree
      .filter((e) => prefix === null || e.path === prefix || e.path.startsWith(`${prefix}/`))
      .map((e) => ({ path: e.path, type: e.type, sha: e.sha, size: e.size ?? null }));
    return { ref, sha: tree.sha, truncated: tree.truncated, entries };
  }

  /**
   * Raw bytes of a file at `ref`. Returns null when the path does not exist at that ref.
   * Throws GitHubInputError for directories, non-files and files above `maxBytes` (content is not
   * downloaded in that case).
   */
  async getRawFile(
    rawPath: string,
    ref: string,
    maxBytes: number = MAX_FILE_BYTES,
  ): Promise<{ path: string; blobSha: string; sizeBytes: number; bytes: Uint8Array } | null> {
    const path = validateRepoPath(rawPath);
    let meta: { type: string; sha: string; size: number; content?: string; encoding?: string } | unknown[];
    try {
      meta = await this.request("GET", this.repoPath(`/contents/${encodePath(path)}`), { query: { ref } });
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) return null;
      throw error;
    }
    if (Array.isArray(meta)) throw new GitHubInputError(`'${path}' is a directory; use get_tree`);
    if (meta.type !== "file") throw new GitHubInputError(`'${path}' is not a regular file (${meta.type})`);
    if (meta.size > maxBytes) throw new GitHubInputError(`'${path}' is larger than ${maxBytes} bytes`);

    let base64 = meta.encoding === "base64" ? meta.content : undefined;
    if (base64 === undefined || base64 === "") {
      // Contents API omits content above 1 MB; fall back to the blob endpoint.
      const blob = await this.request<{ content: string; encoding: string }>(
        "GET",
        this.repoPath(`/git/blobs/${meta.sha}`),
      );
      base64 = blob.encoding === "base64" ? blob.content : "";
    }
    return { path, blobSha: meta.sha, sizeBytes: meta.size, bytes: decodeBase64(base64) };
  }

  /**
   * File for indexing at `ref`. Unlike getRawFile (Contents API, which follows symlinks and serves
   * the target), it resolves the entry in the Git tree and only downloads regular files, by blob SHA.
   * `absent` is returned only when a readable tree proves it; a 404 that could mean lost access
   * throws, so the caller retries instead of deleting vectors.
   */
  async getIndexableFile(rawPath: string, ref: string, maxBytes: number = MAX_FILE_BYTES): Promise<IndexableFile> {
    const path = validateRepoPath(rawPath);
    const segments = path.split("/");
    const name = segments.pop() ?? path;
    const entry = await this.findTreeEntry(ref, segments, name, path);
    if (entry === null) return { kind: "absent" };
    if (entry.type !== "blob" || !REGULAR_FILE_MODES.has(entry.mode)) return { kind: "not_regular", mode: entry.mode };
    const sizeBytes = entry.size ?? 0;
    if (sizeBytes > maxBytes) return { kind: "too_large", sizeBytes };
    const blob = await this.request<{ content: string; encoding: string }>("GET", this.repoPath(`/git/blobs/${entry.sha}`));
    return { kind: "file", path, blobSha: entry.sha, sizeBytes, bytes: decodeBase64(blob.encoding === "base64" ? blob.content : "") };
  }

  /** Whether `rawPath` exists at `ref`, from the Git tree: an unconfirmed 404 throws, never false. */
  async pathExists(rawPath: string, ref: string): Promise<boolean> {
    const path = validateRepoPath(rawPath);
    const segments = path.split("/");
    const name = segments.pop() ?? path;
    return (await this.findTreeEntry(ref, segments, name, path)) !== null;
  }

  /**
   * Entry `name` under directory `segments`, or null when provably absent. Walks down from the
   * commit's root tree by the SHAs of each subtree (documented Get-a-tree calls only). Absence is
   * proven only by a complete (non-truncated) listing that lacks the next segment, or has it as a
   * non-directory; any 404 on the way (lost access, missing commit) throws instead.
   */
  private async findTreeEntry(ref: string, segments: readonly string[], name: string, path: string): Promise<GitTreeEntry | null> {
    const unconfirmed = (why: string): GitHubApiError =>
      new GitHubApiError(404, `cannot confirm whether '${path}' exists at ${ref} (${why})`, "git/trees");
    let treeSha = ref;
    const steps = [...segments, name];
    for (const [depth, step] of steps.entries()) {
      let listing: { truncated: boolean; tree: GitTreeEntry[] };
      try {
        listing = await this.request<{ truncated: boolean; tree: GitTreeEntry[] }>("GET", this.repoPath(`/git/trees/${encodeURIComponent(treeSha)}`));
      } catch (error) {
        if (error instanceof GitHubApiError && error.status === 404) throw unconfirmed("tree not readable");
        throw error;
      }
      const entry = listing.tree.find((e) => e.path === step);
      if (entry === undefined) {
        if (listing.truncated) throw unconfirmed("truncated tree");
        return null;
      }
      if (depth === steps.length - 1) return entry; // by position: a directory may share the file's name
      if (entry.type !== "tree") return null; // a file where a directory was expected
      treeSha = entry.sha;
    }
    return null;
  }

  async getFile(rawPath: string, options: { ref?: string; startLine?: number; endLine?: number } = {}): Promise<FileSlice> {
    const ref = options.ref ?? (await this.getDefaultBranch());
    const file = await this.getRawFile(rawPath, ref);
    if (file === null) throw new GitHubInputError(`'${validateRepoPath(rawPath)}' not found at ${ref}`);
    if (file.bytes.includes(0)) throw new GitHubInputError(`'${file.path}' looks like a binary file`);
    const slice = sliceLines(new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(file.bytes), options.startLine, options.endLine);
    return {
      path: file.path,
      ref,
      blobSha: file.blobSha,
      sizeBytes: file.sizeBytes,
      totalLines: slice.total,
      startLine: slice.start,
      endLine: slice.end,
      content: slice.content,
    };
  }

  async searchCode(rawQuery: string, options: { limit?: number } = {}): Promise<CodeSearchHit[]> {
    const query = sanitizeSearchQuery(rawQuery);
    const result = await this.request<{
      items: { path: string; sha: string; score: number; text_matches?: { fragment: string }[] }[];
    }>("GET", "/search/code", {
      query: { q: `${query} repo:${this.fullName}`, per_page: clampLimit(options.limit, 20, 50) },
      accept: "application/vnd.github.text-match+json",
    });
    return result.items.map((item) => ({
      path: item.path,
      blobSha: item.sha,
      score: item.score,
      fragments: (item.text_matches ?? []).map((m) => m.fragment),
    }));
  }

  async recentCommits(options: { ref?: string; path?: string; limit?: number } = {}): Promise<CommitSummary[]> {
    const commits = await this.request<
      { sha: string; html_url: string; commit: { message: string; author: { name?: string; date?: string } | null } }[]
    >("GET", this.repoPath("/commits"), {
      query: {
        sha: options.ref,
        path: options.path === undefined ? undefined : validateRepoPath(options.path),
        per_page: clampLimit(options.limit, 20, 100),
      },
    });
    return commits.map((c) => ({
      sha: c.sha,
      message: c.commit.message,
      author: c.commit.author?.name ?? null,
      date: c.commit.author?.date ?? null,
      url: c.html_url,
    }));
  }

  async listPullRequests(
    options: { state?: "open" | "closed" | "all"; limit?: number; page?: number } = {},
  ): Promise<{ pullRequests: PullRequestSummary[]; page: number; nextPage: number | null }> {
    const state = options.state ?? "open";
    if (!["open", "closed", "all"].includes(state)) throw new GitHubInputError("state must be open, closed or all");
    const perPage = clampLimit(options.limit, 20, 100);
    const page = options.page === undefined ? 1 : validatePositiveInt(options.page, "page");
    if (page > MAX_PR_PAGE) throw new GitHubInputError(`page must be at most ${MAX_PR_PAGE}`);
    const prs = await this.request<
      {
        number: number;
        title: string;
        state: string;
        draft?: boolean;
        html_url: string;
        updated_at: string;
        user: { login: string } | null;
        head: { ref: string; repo?: { full_name: string } | null };
        base: { ref: string };
      }[]
    >("GET", this.repoPath("/pulls"), {
      query: { state, sort: "updated", direction: "desc", per_page: perPage, page },
    });
    const pullRequests = prs.map((pr) => ({
      number: pr.number,
      title: pr.title,
      state: pr.state,
      draft: pr.draft ?? false,
      head: pr.head.ref,
      // A head in another repository (a fork, or a deleted one) is not a branch of this repository.
      fromFork: (pr.head.repo?.full_name ?? "").toLowerCase() !== this.fullName.toLowerCase(),
      base: pr.base.ref,
      author: pr.user?.login ?? null,
      url: pr.html_url,
      updatedAt: pr.updated_at,
    }));
    // GitHub gives no total here: a full page means there may be more.
    return { pullRequests, page, nextPage: prs.length === perPage && page < MAX_PR_PAGE ? page + 1 : null };
  }

  private readPullRequest(number: number) {
    return this.request<{ number: number; state: string; merged?: boolean; draft?: boolean; head: { sha: string }; base: { sha: string } }>(
      "GET",
      this.repoPath(`/pulls/${number}`),
    );
  }

  /** Head commit and state of one PR (review_task binds its verdict to the head SHA). */
  async getPullRequestHead(rawNumber: number): Promise<{ number: number; headSha: string; state: string; merged: boolean; draft: boolean }> {
    const number = validatePositiveInt(rawNumber, "number");
    const pr = await this.readPullRequest(number);
    if (!SHA_RE.test(pr.head?.sha)) throw new GitHubApiError(502, "pull request head sha is malformed", `/pulls/${number}`);
    return { number: pr.number, headSha: pr.head.sha.toLowerCase(), state: pr.state, merged: pr.merged ?? false, draft: pr.draft ?? false };
  }

  /** State and head/base branch names of one PR (agent guards bind a PR to its task branch). */
  async getPullRequestRefs(
    rawNumber: number,
  ): Promise<{ number: number; state: string; merged: boolean; headRef: string; headRepo: string; baseRef: string }> {
    const number = validatePositiveInt(rawNumber, "number");
    const pr = await this.request<{
      number: number;
      state: string;
      merged?: boolean;
      head: { ref: string; repo: { full_name: string } | null };
      base: { ref: string };
    }>("GET", this.repoPath(`/pulls/${number}`));
    return {
      number: pr.number,
      state: pr.state,
      merged: pr.merged ?? false,
      headRef: pr.head?.ref ?? "",
      // A deleted fork has repo null: it never counts as this repository.
      headRepo: pr.head?.repo?.full_name ?? "",
      baseRef: pr.base?.ref ?? "",
    };
  }

  /**
   * Files changed by a PR (first page, up to 100). `truncated` is true when there may be more, so a
   * caller that needs the exact set must treat it as "too many".
   */
  async listPullRequestFiles(
    rawNumber: number,
  ): Promise<{ files: { path: string; status: string; previousPath: string | null }[]; truncated: boolean }> {
    const number = validatePositiveInt(rawNumber, "number");
    const page = await this.request<{ filename: string; status: string; previous_filename?: string }[]>(
      "GET",
      this.repoPath(`/pulls/${number}/files`),
      { query: { per_page: "100" } },
    );
    const files = page.map((f) => ({ path: f.filename, status: f.status, previousPath: f.previous_filename ?? null }));
    return { files, truncated: page.length >= 100 };
  }

  /**
   * Every comment of a PR, oldest first. Throws past MAX_COMMENT_PAGES: a partial listing could hide
   * a comment, and callers use it to prove one is absent.
   */
  async listPrComments(rawNumber: number): Promise<PrComment[]> {
    const number = validatePositiveInt(rawNumber, "number");
    const comments: PrComment[] = [];
    // One page past the cap only proves the listing ended there.
    for (let page = 1; page <= MAX_COMMENT_PAGES + 1; page++) {
      const batch = await this.request<{ body?: string | null; html_url: string; author_association: string; updated_at: string }[]>(
        "GET",
        this.repoPath(`/issues/${number}/comments`),
        { query: { per_page: String(COMMENTS_PER_PAGE), page: String(page) } },
      );
      if (page > MAX_COMMENT_PAGES) {
        if (batch.length === 0) return comments; // exactly MAX_COMMENT_PAGES full pages
        break;
      }
      comments.push(...batch.map((c) => ({ body: c.body ?? "", url: c.html_url, authorAssociation: c.author_association, updatedAt: c.updated_at })));
      if (batch.length < COMMENTS_PER_PAGE) return comments;
    }
    throw new GitHubInputError(`PR #${number} has more than ${MAX_COMMENT_PAGES * COMMENTS_PER_PAGE} comments; cannot list them all`);
  }

  /** Issue and PR comments of the whole repository changed since `since` (ISO date), newest first, at most `maxPages` pages. */
  async listRecentComments(since: string, maxPages: number): Promise<PrComment[]> {
    const comments: PrComment[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const batch = await this.request<{ body?: string | null; html_url: string; author_association: string; updated_at: string }[]>(
        "GET",
        this.repoPath("/issues/comments"),
        { query: { since, sort: "created", direction: "desc", per_page: String(COMMENTS_PER_PAGE), page: String(page) } },
      );
      comments.push(...batch.map((c) => ({ body: c.body ?? "", url: c.html_url, authorAssociation: c.author_association, updatedAt: c.updated_at })));
      if (batch.length < COMMENTS_PER_PAGE) break;
    }
    return comments;
  }

  /** Whether anyone can read the repository. Asked every time: the visibility can change. */
  async isPublic(): Promise<boolean> {
    const repo = await this.request<{ private: boolean }>("GET", this.repoPath(""));
    return repo.private === false;
  }

  /** The open issue with this exact title and author, or null. The author is checked: anyone can open an issue. */
  async findOpenIssue(title: string, author: string): Promise<{ readonly url: string; readonly body: string } | null> {
    const issues = await this.request<{ title: string; body: string | null; html_url: string; user: { login: string } | null; pull_request?: unknown }[]>(
      "GET",
      this.repoPath("/issues"),
      { query: { state: "open", creator: author, per_page: "100" } },
    );
    const issue = issues.find((i) => i.title === title && i.user?.login === author && i.pull_request === undefined);
    return issue === undefined ? null : { url: issue.html_url, body: issue.body ?? "" };
  }

  async getPrDiff(rawNumber: number, options: { maxBytes?: number } = {}): Promise<PrDiff> {
    const number = validatePositiveInt(rawNumber, "number");
    const maxBytes = options.maxBytes ?? DEFAULT_DIFF_MAX_BYTES;
    const pr = await this.readPullRequest(number);
    if (!SHA_RE.test(pr.head?.sha) || !SHA_RE.test(pr.base?.sha)) {
      throw new GitHubApiError(502, "pull request base or head sha is malformed", `/pulls/${number}`);
    }
    const headSha = pr.head.sha.toLowerCase();
    const baseSha = pr.base.sha.toLowerCase();
    // Compare immutable commits so a concurrent push cannot change the diff paired with headSha.
    const diff = await this.request<string>("GET", this.repoPath(`/compare/${baseSha}...${headSha}`), {
      accept: "application/vnd.github.diff",
      text: true,
    });
    const pull = { number, headSha, state: pr.state, merged: pr.merged ?? false, draft: pr.draft ?? false };
    const bytes = encoder.encode(diff);
    if (bytes.length <= maxBytes) return { ...pull, diff, truncated: false, totalBytes: bytes.length };
    const cut = new TextDecoder().decode(bytes.slice(0, maxBytes)).replace(/�$/, "");
    return { ...pull, diff: cut, truncated: true, totalBytes: bytes.length };
  }

  // ------------------------------------------------------------------ writes (guarded)

  private async getBranchHead(branch: string): Promise<string> {
    try {
      const ref = await this.request<{ object: { sha: string } }>(
        "GET",
        this.repoPath(`/git/ref/heads/${encodePath(branch)}`),
      );
      return ref.object.sha;
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) {
        throw new GitHubInputError(`branch '${branch}' does not exist; call create_branch first`);
      }
      throw error;
    }
  }

  async createBranch(rawName: string, fromRef?: string): Promise<BranchResult> {
    const branch = await this.assertWritableBranch(rawName);
    const source = fromRef === undefined ? await this.getDefaultBranch() : fromRef.trim();
    const sha = SHA_RE.test(source) ? source.toLowerCase() : await this.getBranchHead(validateBranchName(source));
    await this.request("POST", this.repoPath("/git/refs"), { body: { ref: `refs/heads/${branch}`, sha } });
    log.info("github.branch_created", { branch, fromRef: source });
    return { branch, sha, fromRef: source };
  }

  /**
   * The file at `ref` with `edits` applied. Read from the Git tree, not the Contents API, which follows
   * symlinks and would replace the link with its target's text; the mode keeps executables executable.
   */
  private async editFile(path: string, ref: string, edits: readonly TextEdit[]): Promise<{ mode: string; content: string }> {
    const segments = path.split("/");
    const entry = await this.findTreeEntry(ref, segments.slice(0, -1), segments.at(-1) ?? path, path);
    if (entry === null) throw new GitHubInputError(`'${path}' does not exist on the branch; send content to create it`);
    if (entry.type !== "blob" || !REGULAR_FILE_MODES.has(entry.mode)) throw new GitHubInputError(`'${path}' is not a regular file`);
    if ((entry.size ?? 0) > MAX_COMMIT_FILE_BYTES) throw new GitHubInputError(`'${path}' exceeds ${MAX_COMMIT_FILE_BYTES} bytes`);
    const blob = await this.request<{ content: string; encoding: string }>("GET", this.repoPath(`/git/blobs/${entry.sha}`));
    if (blob.encoding !== "base64") throw new GitHubApiError(502, `unexpected encoding of '${path}'`, "git/blobs");
    return { mode: entry.mode, content: applyTextEdits(path, decodeEditable(path, decodeBase64(blob.content)), edits) };
  }

  async commitFiles(input: CommitFilesInput): Promise<CommitResult> {
    this.retriesLeft = MAX_COMMIT_RETRIES;
    const branch = await this.assertWritableBranch(input.branch);
    const message = validateText(input.message, "message", 10_000);
    if (!Array.isArray(input.files) || input.files.length === 0 || input.files.length > MAX_COMMIT_FILES) {
      throw new GitHubInputError(`files must contain 1-${MAX_COMMIT_FILES} entries`);
    }

    const seen = new Set<string>();
    const files = input.files.map((file) => {
      const path = validateRepoPath(file.path);
      if (path.split("/", 1)[0]?.toLowerCase() === PROTECTED_WRITE_PREFIX) {
        throw new GitHubInputError(`'${path}' is under .github/: workflows and repository settings are changed only by the operator`);
      }
      if (seen.has(path)) throw new GitHubInputError(`duplicate path '${path}'`);
      seen.add(path);
      if ("content" in file && typeof file.content !== "string") throw new GitHubInputError(`content for '${path}' must be a string`);
      return { ...file, path };
    });
    // Before any request: the edited files are checked again below, once their final size is known.
    assertCommitSize(files.flatMap((file) => ("content" in file ? [file] : [])));
    const editReads = files.reduce((sum, file) => ("edits" in file ? sum + indexableFileRequests(file.path) : sum), 0);
    if (editReads > MAX_EDIT_READ_REQUESTS) {
      throw new GitHubInputError(
        `these edits need ${editReads} GitHub reads and a commit may use ${MAX_EDIT_READ_REQUESTS} (each file costs its path depth plus one); split the commit. Nothing was committed`,
      );
    }

    const parentSha = await this.getBranchHead(branch);
    if (input.expectedHeadSha !== undefined && input.expectedHeadSha.toLowerCase() !== parentSha.toLowerCase()) {
      throw new GitHubApiError(409, `branch '${branch}' moved: head is ${parentSha}`, "commit_files");
    }
    const parent = await this.request<{ tree: { sha: string } }>("GET", this.repoPath(`/git/commits/${parentSha}`));
    const treeEntries: { path: string; mode: string; type: "blob"; content?: string; sha?: null }[] = [];
    for (const file of files) {
      if ("delete" in file) treeEntries.push({ path: file.path, mode: "100644", type: "blob", sha: null });
      else if ("edits" in file) treeEntries.push({ path: file.path, type: "blob", ...(await this.editFile(file.path, parentSha, file.edits)) });
      else treeEntries.push({ path: file.path, mode: "100644", type: "blob", content: file.content });
    }
    assertCommitSize(treeEntries.flatMap(({ path, content }) => (content === undefined ? [] : [{ path, content }])));
    const tree = await this.request<{ sha: string }>("POST", this.repoPath("/git/trees"), {
      body: { base_tree: parent.tree.sha, tree: treeEntries },
    });
    const commit = await this.request<{ sha: string; html_url: string }>("POST", this.repoPath("/git/commits"), {
      body: { message, tree: tree.sha, parents: [parentSha] },
    });
    // force=false: GitHub rejects the update if the branch moved since we read it (fast-forward only).
    await this.request("PATCH", this.repoPath(`/git/refs/heads/${encodePath(branch)}`), {
      body: { sha: commit.sha, force: false },
    });
    log.info("github.commit_created", { branch, commitSha: commit.sha, filesChanged: treeEntries.length });
    return { branch, commitSha: commit.sha, parentSha, url: commit.html_url, filesChanged: treeEntries.length };
  }

  /**
   * What `commitSha` changed in each file. Never throws: it runs after the commit was applied, and an
   * error there would read as a failed commit and invite a repeated write.
   */
  async commitDiff(commitSha: string): Promise<CommitDiff> {
    try {
      const commit = await this.request<{ files?: GitHubCommitFile[] }>("GET", this.repoPath(`/commits/${commitSha}`));
      if (!Array.isArray(commit.files)) throw new GitHubApiError(502, "commit has no files", "/commits");
      return { diff: summarizeCommitFiles(commit.files) };
    } catch (error) {
      log.warn("github.commit_diff_failed", { commitSha, error });
      return { diff: null, diffError: "the commit was applied, but its diff could not be read; do not commit again, compare the files with get_file" };
    }
  }

  async openPullRequest(input: {
    head: string;
    base?: string;
    title: string;
    body?: string;
    draft?: boolean;
  }): Promise<PullRequestResult> {
    const head = await this.assertWritableBranch(input.head);
    const base = input.base === undefined ? await this.getDefaultBranch() : validateBranchName(input.base);
    const title = validateText(input.title, "title", 256);
    const body = input.body === undefined ? "" : input.body;
    if (body.length > MAX_TEXT_BODY) throw new GitHubInputError(`body exceeds ${MAX_TEXT_BODY} characters`);
    const pr = await this.request<{ number: number; html_url: string; draft?: boolean }>(
      "POST",
      this.repoPath("/pulls"),
      { body: { head, base, title, body, draft: input.draft ?? false } },
    );
    log.info("github.pull_request_opened", { number: pr.number, head, base });
    return { number: pr.number, url: pr.html_url, head, base, draft: pr.draft ?? false };
  }

  async commentPr(rawNumber: number, rawBody: string): Promise<CommentResult> {
    const number = validatePositiveInt(rawNumber, "number");
    const body = validateText(rawBody, "body", MAX_TEXT_BODY);
    const comment = await this.request<{ id: number; html_url: string }>(
      "POST",
      this.repoPath(`/issues/${number}/comments`),
      { body: { body } },
    );
    return { id: comment.id, url: comment.html_url };
  }

  async deletePrComment(rawCommentId: number): Promise<void> {
    const id = validatePositiveInt(rawCommentId, "commentId");
    await this.request<unknown>("DELETE", this.repoPath(`/issues/comments/${id}`));
    log.info("github.comment_deleted", { commentId: id });
  }
}
