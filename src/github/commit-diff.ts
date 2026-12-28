/**
 * Per-file diff summary that commit_files returns. The tool replaces whole files, so an agent can drop
 * or alter a line it never meant to touch and not notice (PR #260): the removed lines make it visible.
 */
import type { CommitDiffFile } from "./types";

/** Removed lines returned for a whole commit, and characters kept of each one. The counts are always complete. */
export const MAX_REMOVED_LINES = 200;
export const MAX_REMOVED_LINE_CHARS = 500;

/** One entry of `files` in GitHub's GET /commits/{sha}. `patch` is missing for binary and very large files. */
export interface GitHubCommitFile {
  readonly filename: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
  readonly previous_filename?: string;
  readonly patch?: string;
}

const clip = (line: string): string => (line.length > MAX_REMOVED_LINE_CHARS ? `${line.slice(0, MAX_REMOVED_LINE_CHARS)}…` : line);

export function summarizeCommitFiles(files: readonly GitHubCommitFile[]): CommitDiffFile[] {
  let budget = MAX_REMOVED_LINES;
  return files.map((file) => {
    // A deleted file was asked for as a whole: listing its text would only use up the budget.
    const wanted = file.status === "removed" ? 0 : file.deletions;
    // GitHub's patch has no ---/+++ header, so a leading "-" is always a removed line.
    const removed = wanted === 0 ? [] : (file.patch ?? "").split("\n").filter((line) => line.startsWith("-"));
    const removedLines = removed.slice(0, budget).map((line) => clip(line.slice(1)));
    budget -= removedLines.length;
    return {
      path: file.filename,
      status: file.status,
      ...(file.previous_filename === undefined ? {} : { previousPath: file.previous_filename }),
      additions: file.additions,
      deletions: file.deletions,
      removedLines,
      removedLinesTruncated: removedLines.length < wanted,
    };
  });
}
