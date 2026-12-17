/**
 * Service-layer error and input validators shared by workflow, memory, rebalancer, context-pack
 * and the command interpreter. HTTP/MCP adapters map ServiceError.code to a status.
 */
import { validateAgentId } from "../do/coordinator";
import { containsCredential } from "../indexing/filter";

export type ServiceErrorCode = "invalid_input" | "not_found" | "conflict" | "forbidden";

export const SERVICE_ERROR_STATUS: Readonly<Record<ServiceErrorCode, number>> = {
  invalid_input: 400,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
};

export class ServiceError extends Error {
  override readonly name: string = "ServiceError";
  constructor(
    readonly code: ServiceErrorCode,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
  }
}

export const invalid = (message: string): ServiceError => new ServiceError("invalid_input", message);

export function reqString(value: unknown, field: string, max: number, min = 1): string {
  if (typeof value !== "string") throw invalid(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) throw invalid(`${field} must have ${min}-${max} characters`);
  return trimmed;
}

export function optString(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw invalid(`${field} must be a string`);
  if (value.length > max) throw invalid(`${field} exceeds ${max} characters`);
  return value;
}

/**
 * Rejects agent-written text that carries a credential before it reaches D1 or Vectorize, where
 * every agent can read it. The message never echoes the matched value.
 */
export function withoutCredential<T extends string | null>(value: T, field: string): T {
  if (value !== null && containsCredential(value)) {
    throw invalid(`${field} looks like it contains a credential; remove it and send again`);
  }
  return value;
}

export function reqInt(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw invalid(`${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function oneOf<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw invalid(`${field} must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

export function stringArray(value: unknown, field: string, maxItems: number, maxLen: number): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > maxItems) throw invalid(`${field} must be an array of at most ${maxItems} items`);
  return value.map((item, i) => reqString(item, `${field}[${i}]`, maxLen));
}

export function agentId(value: unknown, field = "agent"): string {
  try {
    return validateAgentId(value);
  } catch {
    throw invalid(`${field} must be 1-100 chars of [A-Za-z0-9_.:-]`);
  }
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,99}$/;

export function projectSlug(value: unknown): string {
  if (typeof value !== "string" || !SLUG_RE.test(value.trim())) {
    throw invalid("project slug must be 1-100 chars of [a-z0-9-]");
  }
  return value.trim();
}

/** JSON column parser: falls back to `[]` for corrupt data instead of crashing a whole listing. */
export function parseJsonArray<T = unknown>(raw: unknown): T[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}
