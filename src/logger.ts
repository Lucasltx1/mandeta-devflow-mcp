/**
 * Structured JSON logger for Workers Logs (observability.enabled = true).
 * Every entry is one JSON line; values under sensitive keys are redacted recursively so secrets,
 * tokens, cookies and auth headers never reach the log pipeline.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogFields = Readonly<Record<string, unknown>>;

export interface Logger {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
  child(fields: LogFields): Logger;
}

const REDACTED = "[REDACTED]";
const MAX_DEPTH = 6;
const MAX_STRING_LENGTH = 2_000;
const SENSITIVE_KEY =
  /(authorization|cookie|token(?!s)|secret|password|passwd|api[-_]?key|private[-_]?key|master[-_]?key|signature|jwt|assertion|credential|session)/i;

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key);
}

function truncate(value: string): string {
  return value.length > MAX_STRING_LENGTH ? `${value.slice(0, MAX_STRING_LENGTH)}…[truncated]` : value;
}

function serializeError(error: Error, depth: number): Record<string, unknown> {
  return {
    name: error.name,
    message: truncate(error.message),
    ...(error.stack === undefined ? {} : { stack: truncate(error.stack) }),
    ...(error.cause === undefined ? {} : { cause: sanitize(error.cause, depth + 1) }),
  };
}

/** Returns a JSON-safe deep copy with sensitive keys redacted. Never mutates the input. */
export function sanitize(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return "[MaxDepth]";
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return truncate(value);
  if (typeof value === "bigint") return value.toString();
  if (value === undefined || typeof value === "function" || typeof value === "symbol") return undefined;
  if (value instanceof Error) return serializeError(value, depth);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((item) => sanitize(item, depth + 1));
  if (value instanceof Headers) {
    return sanitize(Object.fromEntries(value.entries()), depth + 1);
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = isSensitiveKey(key) ? REDACTED : sanitize(item, depth + 1);
  }
  return out;
}

function emit(level: LogLevel, event: string, base: LogFields, fields: LogFields | undefined): void {
  const entry = {
    ...(sanitize({ ...base, ...fields }) as Record<string, unknown>),
    level,
    event,
    ts: new Date().toISOString(),
  };
  let line: string;
  try {
    line = JSON.stringify(entry);
  } catch {
    line = JSON.stringify({ level, event, ts: entry.ts, logError: "unserializable fields" });
  }
  switch (level) {
    case "debug":
      console.debug(line);
      break;
    case "info":
      console.info(line);
      break;
    case "warn":
      console.warn(line);
      break;
    case "error":
      console.error(line);
      break;
  }
}

export function createLogger(base: LogFields = {}): Logger {
  return {
    debug: (event, fields) => emit("debug", event, base, fields),
    info: (event, fields) => emit("info", event, base, fields),
    warn: (event, fields) => emit("warn", event, base, fields),
    error: (event, fields) => emit("error", event, base, fields),
    child: (fields) => createLogger({ ...base, ...fields }),
  };
}

export const logger: Logger = createLogger({ service: "mandeta-devflow-mcp" });
