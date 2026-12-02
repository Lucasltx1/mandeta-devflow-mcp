/**
 * Line-preserving chunker (docs/SPEC.md "Fora de escopo": no AST; Markdown headers, code windows
 * with overlap). Every chunk keeps path, blob_sha and its exact 1-based inclusive line range so
 * callers can re-read the source with get_file(start_line, end_line).
 */

export const MAX_CHUNK_LINES = 60;
export const CHUNK_OVERLAP_LINES = 10;
export const MAX_CHUNK_CHARS = 2_400;
export const MAX_CHUNKS_PER_FILE = 300;
/** How far back from a window end we look for a blank line to cut on. */
const SNAP_LOOKBACK_LINES = 15;

export interface Chunk {
  readonly path: string;
  readonly blobSha: string;
  readonly chunkIndex: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
}

interface Section {
  readonly start: number; // 0-based index into lines
  readonly end: number; // exclusive
}

const MARKDOWN_EXT = /\.(md|mdx|markdown)$/i;
const HEADING_RE = /^#{1,6}\s/;
const FENCE_RE = /^\s*(```|~~~)/;

/** Splits Markdown into sections at headings (ignoring `#` lines inside fenced code blocks). */
function markdownSections(lines: readonly string[]): Section[] {
  const starts: number[] = [0];
  let inFence = false;
  lines.forEach((line, i) => {
    if (FENCE_RE.test(line)) inFence = !inFence;
    else if (!inFence && i > 0 && HEADING_RE.test(line)) starts.push(i);
  });
  return starts.map((start, i) => ({ start, end: starts[i + 1] ?? lines.length }));
}

/** Picks a window end in (start, start+MAX_CHUNK_LINES], preferring a blank line near the end. */
function windowEnd(lines: readonly string[], start: number, limit: number): number {
  const hardEnd = Math.min(start + MAX_CHUNK_LINES, limit);
  if (hardEnd === limit) return hardEnd;
  for (let i = hardEnd - 1; i > hardEnd - SNAP_LOOKBACK_LINES && i > start + CHUNK_OVERLAP_LINES; i--) {
    if (lines[i]?.trim() === "") return i + 1;
  }
  return hardEnd;
}

/** Shrinks [start, end) until its text fits MAX_CHUNK_CHARS (keeps at least one line). */
function fitChars(lines: readonly string[], start: number, end: number): number {
  let size = 0;
  for (let i = start; i < end; i++) {
    size += (lines[i]?.length ?? 0) + 1;
    if (size > MAX_CHUNK_CHARS) return Math.max(i, start + 1);
  }
  return end;
}

/** Windows one section with overlap. Returns [start, end) pairs (0-based, end exclusive). */
function windowSection(lines: readonly string[], section: Section): Section[] {
  const out: Section[] = [];
  let start = section.start;
  while (start < section.end) {
    const end = fitChars(lines, start, windowEnd(lines, start, section.end));
    out.push({ start, end });
    if (end >= section.end) break;
    // Overlap only when the window is long enough; always make progress.
    start = Math.max(end - CHUNK_OVERLAP_LINES, start + 1);
    if (end - start < CHUNK_OVERLAP_LINES) start = end;
  }
  return out;
}

export function chunkFile(input: { path: string; blobSha: string; content: string }): Chunk[] {
  const lines = input.content.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const sections = MARKDOWN_EXT.test(input.path)
    ? markdownSections(lines)
    : [{ start: 0, end: lines.length }];

  const chunks: Chunk[] = [];
  for (const section of sections) {
    for (const window of windowSection(lines, section)) {
      const raw = lines.slice(window.start, window.end).join("\n");
      if (raw.trim() === "") continue;
      chunks.push({
        path: input.path,
        blobSha: input.blobSha,
        chunkIndex: chunks.length,
        startLine: window.start + 1,
        endLine: window.end,
        // A single over-long line still has to fit the embedding budget.
        text: raw.length > MAX_CHUNK_CHARS ? raw.slice(0, MAX_CHUNK_CHARS) : raw,
      });
      if (chunks.length >= MAX_CHUNKS_PER_FILE) return chunks;
    }
  }
  return chunks;
}

/** Text actually embedded: path + line range header improves retrieval for path-ish queries. */
export function embeddingText(chunk: Chunk): string {
  return `File: ${chunk.path} (lines ${chunk.startLine}-${chunk.endLine})\n${chunk.text}`;
}
