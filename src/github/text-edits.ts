/**
 * Exact text replacements for commit_files. An agent that changes one line of a long file sends only
 * that line, instead of the whole file, which it may reproduce with losses.
 */
import { GitHubInputError, type TextEdit } from "./types";

export const MAX_EDITS_PER_FILE = 100;

/** Overlapping matches count: "aa" occurs twice in "aaa", so replacing it there would be a guess. */
function countOccurrences(text: string, wanted: string): number {
  let count = 0;
  for (let at = text.indexOf(wanted); at !== -1; at = text.indexOf(wanted, at + 1)) count += 1;
  return count;
}

/** Applies `edits` in order; each oldText must occur exactly once at its turn. Errors never quote the file. */
export function applyTextEdits(path: string, original: string, edits: readonly TextEdit[]): string {
  if (edits.length === 0 || edits.length > MAX_EDITS_PER_FILE) throw new GitHubInputError(`edits of '${path}' must contain 1-${MAX_EDITS_PER_FILE} entries`);
  const edited = edits.reduce((text, { oldText, newText }, i) => {
    const which = `edit ${i + 1} of '${path}'`;
    if (oldText === "") throw new GitHubInputError(`${which}: old_text must not be empty`);
    const count = countOccurrences(text, oldText);
    if (count === 0) throw new GitHubInputError(`${which}: old_text not found; copy it exactly from get_file, including spaces and line breaks. Nothing was committed`);
    if (count > 1) throw new GitHubInputError(`${which}: old_text occurs ${count} times; include more of the surrounding text. Nothing was committed`);
    // By position, not String.replace: "$&" and similar in newText are plain text.
    const index = text.indexOf(oldText);
    return text.slice(0, index) + newText + text.slice(index + oldText.length);
  }, original);
  if (edited === original) throw new GitHubInputError(`the edits of '${path}' change nothing. Nothing was committed`);
  return edited;
}

/** The file's exact text, byte order mark included, or a refusal: a lossy decoding would corrupt it on the way back. */
export function decodeEditable(path: string, bytes: Uint8Array): string {
  if (bytes.includes(0)) throw new GitHubInputError(`'${path}' looks like a binary file; edits work only on text`);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new GitHubInputError(`'${path}' is not valid UTF-8; edits work only on text`);
  }
}
