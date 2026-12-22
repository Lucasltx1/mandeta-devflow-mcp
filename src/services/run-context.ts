/**
 * Repository files for a run's prompt (docs/adr/ADR-006-first-v3-run.md). With only the task's text,
 * the model invents the commands and names it was not given.
 *
 * The paths are the task's `files` and those written in its text. They are read from the default
 * branch through the same filter as the semantic index, so a secret file never reaches the model.
 */
import type { IndexableFile } from "../github/client";
import { indexableFileRequests, validateRepoPath } from "../github/client";
import { checkContent, checkPath, MAX_INDEX_FILE_BYTES } from "../indexing/filter";

export const MAX_CONTEXT_FILES = 6;
/** Workers Free allows 50 outgoing requests per invocation; the delivery to the orchestrator needs some. */
export const MAX_CONTEXT_REQUESTS = 40;
/** A smaller piece of a file says too little to be worth its header. */
const MIN_PIECE_BYTES = 200;
const PATH_IN_TEXT = /(?<![\w./@-])(?:[\w.@-]+\/)*[\w.@-]+\.(?:cjs|css|html|js|json|jsonc|jsx|md|mjs|py|sh|sql|toml|ts|tsx|txt|yaml|yml)(?![\w/-])/g;

/** Reads one file of the default branch. Throws when GitHub cannot answer, so a failure is never taken for a missing file. */
export type FileReader = (path: string) => Promise<IndexableFile>;

export interface ContextPath {
  readonly path: string;
  /** Only written in the task's text. It may be no path at all, such as "Node.js". */
  readonly cited: boolean;
}

interface Piece {
  readonly path: string;
  readonly text: string;
  readonly note: string | null;
}

const encoder = new TextEncoder();
const bytesOf = (text: string): number => encoder.encode(text).byteLength;

/** The task's files first, then the paths in its text, without repetition. */
export function contextPaths(files: readonly string[], text: string): ContextPath[] {
  const paths = new Map<string, ContextPath>();
  const add = (raw: string, cited: boolean): void => {
    try {
      const path = validateRepoPath(raw);
      if (!paths.has(path)) paths.set(path, { path, cited });
    } catch {
      // Not a path of the repository, such as "../x".
    }
  };
  for (const file of files) add(file, false);
  for (const match of text.match(PATH_IN_TEXT) ?? []) add(match, true);
  return [...paths.values()];
}

/** The start of `text` in at most `limit` bytes, ending at a line break when there is one. */
export function cutText(text: string, limit: number): string {
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= limit) return text;
  // `stream` drops a character that was cut in half instead of replacing it.
  const head = new TextDecoder().decode(bytes.subarray(0, Math.max(0, limit)), { stream: true });
  const lastBreak = head.lastIndexOf("\n");
  return lastBreak > 0 ? head.slice(0, lastBreak + 1) : head;
}

async function readPiece({ path, cited }: ContextPath, read: FileReader): Promise<Piece | null> {
  const without = (note: string): Piece => ({ path, text: "", note });
  if (!checkPath(path).ok) return without("not available");
  const file = await read(path);
  if (file.kind === "absent") return cited ? null : without("does not exist yet");
  if (file.kind !== "file") return without("not available");
  const { text } = checkContent(file.bytes);
  if (text === null) return without("not available");
  return text === "" ? without("empty") : { path, text, note: null };
}

/** The blocks of files that fit in `limit` bytes, or "" when the task names none. */
export async function fileContext(paths: readonly ContextPath[], limit: number, read: FileReader | null): Promise<string> {
  if (paths.length === 0) return "";
  let requests = 0;
  const found = await Promise.all(paths.map(async (item, index): Promise<Piece | null> => {
    requests += indexableFileRequests(item.path);
    if (read === null) return { path: item.path, text: "", note: "not available" };
    if (index >= MAX_CONTEXT_FILES || requests > MAX_CONTEXT_REQUESTS) return { path: item.path, text: "", note: "left out: too many files" };
    return readPiece(item, read);
  }));
  const pieces = found.filter((piece) => piece !== null);

  // Random, so that the text of a file cannot close its own block.
  const tag = `file-${crypto.randomUUID().slice(0, 8)}`;
  const block = ({ path, text, note }: Piece): string => {
    const open = `<${tag} path=${JSON.stringify(path)}${note === null ? "" : ` note=${JSON.stringify(note)}`}`;
    return text === "" ? `${open} />` : `${open}>\n${text}${text.endsWith("\n") ? "" : "\n"}</${tag}>`;
  };
  const cutNote = (kept: number, total: number): string => `cut: first ${kept} of ${total} bytes`;
  const heading = "## Files of the repository";
  // Everything but the texts, with the longest note each may need and 3 bytes for line breaks.
  const frame = (piece: Piece): number =>
    bytesOf(block({ ...piece, text: piece.text === "" ? "" : "\n", note: piece.note ?? cutNote(MAX_INDEX_FILE_BYTES, MAX_INDEX_FILE_BYTES) })) + 3;

  let left = limit - bytesOf(heading);
  const chosen: Piece[] = [];
  for (const piece of pieces) {
    if (frame(piece) > left) break;
    left -= frame(piece);
    chosen.push(piece);
  }
  if (chosen.length === 0) return "";

  // Smallest first: what a small file does not use goes to the larger ones.
  const texts = new Map<string, Piece>();
  const bySize = chosen.filter(({ text }) => text !== "").sort((a, b) => bytesOf(a.text) - bytesOf(b.text));
  bySize.forEach((piece, index) => {
    const total = bytesOf(piece.text);
    const share = Math.floor(left / (bySize.length - index));
    const text = total <= share ? piece.text : share < MIN_PIECE_BYTES ? "" : cutText(piece.text, share);
    const kept = bytesOf(text);
    left -= kept;
    texts.set(piece.path, { path: piece.path, text, note: kept === total ? null : kept === 0 ? "left out: no space" : cutNote(kept, total) });
  });
  return [heading, ...chosen.map((piece) => block(texts.get(piece.path) ?? piece))].join("\n\n");
}
