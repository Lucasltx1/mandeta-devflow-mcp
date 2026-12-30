/**
 * Shared types and errors for the GitHub integration (docs/SPEC.md "Requisitos funcionais" 4 and 5).
 */

export type GitHubEnv = {
  readonly GITHUB_TOKEN?: string;
  readonly GITHUB_REPO_OWNER: string;
  readonly GITHUB_REPO_NAME: string;
  readonly GITHUB_DEFAULT_BRANCH: string;
};

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

/** Invalid caller input (bad path, branch name, line range...). Maps to HTTP 400. */
export class GitHubInputError extends Error {
  override readonly name = "GitHubInputError";
}

/** Write attempted on the protected default branch. Maps to HTTP 403. */
export class ProtectedBranchError extends Error {
  override readonly name = "ProtectedBranchError";
  constructor(readonly branch: string) {
    super(`Direct writes to the default branch '${branch}' are blocked; use a work branch and open a pull request`);
  }
}

/** Non-2xx response from the GitHub API. `message` never contains the token. */
export class GitHubApiError extends Error {
  override readonly name: string = "GitHubApiError";
  constructor(
    readonly status: number,
    message: string,
    readonly endpoint: string,
  ) {
    super(message);
  }
}

/** Primary or secondary rate limit hit. `resetAt` is epoch ms when the caller may retry. */
export class GitHubRateLimitError extends GitHubApiError {
  override readonly name = "GitHubRateLimitError";
  constructor(
    status: number,
    endpoint: string,
    readonly resetAt: number,
  ) {
    super(status, `GitHub rate limit exceeded; retry after ${new Date(resetAt).toISOString()}`, endpoint);
  }
}

// ---------------------------------------------------------------------------------------------
// Read results
// ---------------------------------------------------------------------------------------------

export interface TreeEntry {
  readonly path: string;
  readonly type: "blob" | "tree" | "commit";
  readonly sha: string;
  readonly size: number | null;
}

export interface TreeResult {
  readonly ref: string;
  readonly sha: string;
  readonly truncated: boolean;
  readonly entries: readonly TreeEntry[];
}

export interface FileSlice {
  readonly path: string;
  readonly ref: string;
  readonly blobSha: string;
  readonly sizeBytes: number;
  readonly totalLines: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly content: string;
}

export interface CodeSearchHit {
  readonly path: string;
  readonly blobSha: string;
  readonly score: number;
  readonly fragments: readonly string[];
}

export interface CommitSummary {
  readonly sha: string;
  readonly message: string;
  readonly author: string | null;
  readonly date: string | null;
  readonly url: string;
}

export interface PullRequestSummary {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly draft: boolean;
  readonly head: string;
  /** True when the head branch lives in another repository (a fork, or a deleted one). */
  readonly fromFork: boolean;
  readonly base: string;
  readonly author: string | null;
  readonly url: string;
  readonly updatedAt: string;
}

export interface PrDiff {
  readonly number: number;
  readonly headSha: string;
  readonly state: string;
  readonly merged: boolean;
  readonly draft: boolean;
  readonly diff: string;
  readonly truncated: boolean;
  readonly totalBytes: number;
}

// ---------------------------------------------------------------------------------------------
// Write inputs / results
// ---------------------------------------------------------------------------------------------

/** Replaces `oldText`, which must occur exactly once in the file, by `newText`. */
export interface TextEdit {
  readonly oldText: string;
  readonly newText: string;
}

export type FileChange =
  | { readonly path: string; readonly content: string }
  | { readonly path: string; readonly edits: readonly TextEdit[] }
  | { readonly path: string; readonly delete: true };

export interface CommitFilesInput {
  readonly branch: string;
  readonly message: string;
  readonly files: readonly FileChange[];
  /** Optimistic concurrency: fail if the branch head moved away from this sha. */
  readonly expectedHeadSha?: string;
}

export interface CommitResult {
  readonly branch: string;
  readonly commitSha: string;
  readonly parentSha: string;
  readonly url: string;
  readonly filesChanged: number;
}

/** What a commit did to one file, compared with its parent commit. */
export interface CommitDiffFile {
  readonly path: string;
  readonly status: string;
  readonly previousPath?: string;
  readonly additions: number;
  readonly deletions: number;
  /** Text of the lines the commit removed or rewrote. Empty for a deleted file. */
  readonly removedLines: readonly string[];
  /** True when `removedLines` leaves out some of the `deletions` (size limit, or GitHub sent no patch). */
  readonly removedLinesTruncated: boolean;
}

export interface CommitDiff {
  /** Null when GitHub did not return the diff. The commit exists all the same. */
  readonly diff: readonly CommitDiffFile[] | null;
  readonly diffError?: string;
}

export interface BranchResult {
  readonly branch: string;
  readonly sha: string;
  readonly fromRef: string;
}

export interface PullRequestResult {
  readonly number: number;
  readonly url: string;
  readonly head: string;
  readonly base: string;
  readonly draft: boolean;
}

export interface CommentResult {
  readonly id: number;
  readonly url: string;
}

// ---------------------------------------------------------------------------------------------
// Index queue contract (producer: webhook / trigger_reindex, consumer: indexing pipeline)
// ---------------------------------------------------------------------------------------------

export interface IndexJobMessage {
  readonly type: "index_files";
  readonly syncRunId: number;
  readonly commitSha: string;
  /** Repo-relative paths to (re)index at `commitSha`. */
  readonly upserts: readonly string[];
  /** Repo-relative paths whose vectors must be deleted. */
  readonly deletes: readonly string[];
  /**
   * Which indexes the job writes: "all" (default; active + candidate if bound, candidate failures
   * isolated) or "next" (only the candidate, used to fill it during a blue/green change).
   */
  readonly target?: "all" | "next";
  /** Re-embed even when the target's bookkeeping already lists the blob (full reindex). */
  readonly force?: boolean;
}
