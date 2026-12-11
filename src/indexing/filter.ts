/**
 * Anti-leak filter for the semantic index (docs/SPEC.md "Prevenção de vazamento").
 * Runs BEFORE any content is downloaded or embedded: path denylist first, then size, then a
 * content check (binary bytes, private keys / well-known credential formats).
 */

export const MAX_INDEX_FILE_BYTES = 512 * 1024;
const BINARY_SNIFF_BYTES = 8_000;

export type FilterResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

const OK: FilterResult = { ok: true };
const deny = (reason: string): FilterResult => ({ ok: false, reason });

/** Directories excluded wherever they appear in the path. */
const DENIED_DIRS = new Set(["secrets", "node_modules", "dist", ".git", ".wrangler", ".venv", "__pycache__"]);

/** Secret-bearing files by exact basename (lowercase). */
const DENIED_BASENAMES = new Set([".dev.vars", ".npmrc", ".pypirc", ".netrc", "credentials.json", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"]);

/** Secret-bearing extensions. */
const SECRET_EXTENSIONS = new Set(["pem", "key", "p12", "pfx", "jks", "keystore", "crt", "cer", "der", "asc", "gpg"]);

/** Binary or generated-noise extensions. */
const BINARY_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tif", "tiff", "psd", "avif", "heic",
  "mp3", "mp4", "wav", "ogg", "webm", "mov", "avi", "flac",
  "zip", "gz", "tgz", "bz2", "xz", "7z", "rar", "tar", "jar", "war",
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
  "woff", "woff2", "ttf", "otf", "eot",
  "exe", "dll", "so", "dylib", "bin", "o", "a", "class", "pyc", "wasm", "node",
  "sqlite", "sqlite3", "db", "map", "lock",
]);

const NOISE_BASENAMES = new Set(["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "cargo.lock", "poetry.lock"]);

/** Content patterns that mean "this file carries a credential": never embed it. */
const SECRET_CONTENT_PATTERNS: readonly RegExp[] = [
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----/,
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{60,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, // Slack tokens
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}\b/, // OpenAI / Anthropic style keys
];

/** True when `text` carries a well-known credential format (same patterns the index rejects). */
export function containsCredential(text: string): boolean {
  return SECRET_CONTENT_PATTERNS.some((re) => re.test(text));
}

/** Evaluation fixtures would match their own golden queries and skew vector_eval. */
const DENIED_PATHS = new Set(["tests/fixtures/golden-queries.json"]);

/** Path-only check. Cheap: run it before downloading anything. */
export function checkPath(path: string): FilterResult {
  const segments = path.toLowerCase().split("/");
  const basename = segments[segments.length - 1] ?? "";
  if (segments.slice(0, -1).some((dir) => DENIED_DIRS.has(dir))) return deny("denied_directory");
  if (DENIED_PATHS.has(path.toLowerCase())) return deny("eval_fixture");
  if (basename.startsWith(".env")) return deny("env_file");
  if (DENIED_BASENAMES.has(basename)) return deny("secret_file");
  const dot = basename.lastIndexOf(".");
  const ext = dot > 0 ? basename.slice(dot + 1) : "";
  if (SECRET_EXTENSIONS.has(ext)) return deny("secret_extension");
  if (BINARY_EXTENSIONS.has(ext)) return deny("binary_extension");
  if (NOISE_BASENAMES.has(basename) || basename.endsWith(".min.js") || basename.endsWith(".min.css")) {
    return deny("generated_file");
  }
  return OK;
}

export function checkSize(sizeBytes: number): FilterResult {
  return sizeBytes > MAX_INDEX_FILE_BYTES ? deny("too_large") : OK;
}

/** Content check: NUL byte in the first 8 KB → binary; credential patterns → secret. */
export function checkContent(bytes: Uint8Array): { result: FilterResult; text: string | null } {
  if (bytes.length > MAX_INDEX_FILE_BYTES) return { result: deny("too_large"), text: null };
  if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return { result: deny("binary_content"), text: null };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return { result: deny("not_utf8"), text: null };
  }
  if (containsCredential(text)) return { result: deny("secret_content"), text: null };
  return { result: OK, text };
}
