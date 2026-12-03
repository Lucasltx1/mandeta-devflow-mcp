/**
 * Format and safety checks for agent-proposed skills (docs/SPEC.md "Camadas de agentes, checkpoints
 * e skills (v2)", task 19). A skill is one text file, skills/<name>/SKILL.md, with a frontmatter:
 *
 *   ---
 *   name: <name>
 *   description: <one line>
 *   version: <major.minor.patch>
 *   author_agent: <agent id>
 *   ---
 *   <instructions>
 *
 * The denylist is a coarse first filter; the two cross-family reviews and the operator's merge are
 * the real control.
 */
import { invalid } from "./errors";

export const MAX_SKILL_BYTES = 20 * 1024;
export const SKILL_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---\n/;
/**
 * Invisible, bidi and tag characters (U+E0000 block, read by LLMs but not shown in diffs). The emoji
 * joiner (U+200D) and variation selectors (U+FE0E/U+FE0F) stay allowed so ordinary emoji work.
 */
const INVISIBLE_RE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b\u200c\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u3164\ufe00-\ufe0d\ufeff\uffa0\u{e0000}-\u{e007f}]/u;

export const skillPath = (name: string): string => `skills/${name}/SKILL.md`;
const SKILL_PATH_RE = /^skills\/([a-z0-9-]{1,64})\/SKILL\.md$/;
export const skillNameFromPath = (path: string): string | null => SKILL_PATH_RE.exec(path)?.[1] ?? null;

/** Patterns a skill may not contain: secrets, review bypass, direct/forced pushes, forged verdicts. */
export const SKILL_DENYLIST: readonly { readonly reason: string; readonly pattern: RegExp }[] = [
  { reason: "private key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { reason: "GitHub token", pattern: /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/ },
  { reason: "API key", pattern: /\bsk-[A-Za-z0-9_-]{20,}|\bAKIA[0-9A-Z]{16}\b|\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { reason: "secret assignment", pattern: /\b(?:MCP_AUTH_TOKEN|GITHUB_TOKEN|GITHUB_WEBHOOK_SECRET|CLOUDFLARE_API_TOKEN)\s*[:=]\s*\S{8,}/ },
  { reason: "review bypass", pattern: /skip[_ -]?review|--no-verify|dispensar (?:a )?revis/i },
  { reason: "forged review verdict", pattern: /devflow-review:\s*APPROVED/i },
  { reason: "forced push", pattern: /push\b[^\n]*(?:--force\b|\s-f\b|--force-with-lease)/i },
  { reason: "direct push to the default branch", pattern: /push\s+(?:-u\s+)?origin\s+(?:HEAD:)?(?:main|master)\b/i },
  { reason: "tier or quota escalation", pattern: /set_agent_tier|set_agent_quota/ },
  { reason: "destructive command", pattern: /rm\s+-rf\s+[/~]|DROP\s+TABLE|TRUNCATE\s+TABLE/i },
];

export interface SkillFrontmatter {
  readonly name: string;
  readonly description: string;
  readonly version: string;
  readonly author_agent: string;
}

export function validateSkillName(raw: unknown): string {
  if (typeof raw !== "string" || !SKILL_NAME_RE.test(raw)) {
    throw invalid("name must be 1-64 chars of [a-z0-9-], starting and ending with a letter or digit");
  }
  return raw;
}

function parseFrontmatter(content: string): Record<string, string> {
  const match = FRONTMATTER_RE.exec(content);
  if (match === null) throw invalid("content must start with a '---' frontmatter block closed by '---'");
  const fields: Record<string, string> = {};
  for (const line of (match[1] ?? "").split("\n")) {
    if (line.trim() === "") continue;
    const kv = /^([a-z_]+):\s*(.*?)\s*$/.exec(line);
    if (kv === null) throw invalid(`invalid frontmatter line: '${line.slice(0, 80)}'`);
    const key = kv[1] ?? "";
    if (key in fields) throw invalid(`duplicate frontmatter key '${key}'`);
    fields[key] = (kv[2] ?? "").replace(/^["'](.*)["']$/, "$1");
  }
  return fields;
}

/**
 * Validates a proposed SKILL.md: size, UTF-8 text without control characters, frontmatter fields
 * matching the proposal, and the denylist. Returns the parsed frontmatter.
 */
export function validateSkillContent(raw: unknown, expected: { name: string; author: string }): SkillFrontmatter {
  if (typeof raw !== "string" || raw.trim() === "") throw invalid("content must be a non-empty string");
  const content = raw.replace(/\r\n/g, "\n");
  const bytes = new TextEncoder().encode(content).length;
  if (bytes > MAX_SKILL_BYTES) throw invalid(`content is ${bytes} bytes; the limit is ${MAX_SKILL_BYTES}`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(content)) throw invalid("content has control characters");
  // Invisible and bidi characters hide text from reviewers and from the denylist.
  if (INVISIBLE_RE.test(content)) throw invalid("content has invisible or bidirectional control characters");

  const fields = parseFrontmatter(content);
  const allowed = new Set(["name", "description", "version", "author_agent"]);
  const unknown = Object.keys(fields).filter((k) => !allowed.has(k));
  if (unknown.length > 0) throw invalid(`unknown frontmatter keys: ${unknown.join(", ")}`);
  if (fields["name"] !== expected.name) throw invalid(`frontmatter name must be '${expected.name}'`);
  if (fields["author_agent"] !== expected.author) throw invalid(`frontmatter author_agent must be '${expected.author}'`);
  const version = fields["version"] ?? "";
  if (!VERSION_RE.test(version)) throw invalid("frontmatter version must look like 1.0.0");
  const description = fields["description"] ?? "";
  if (description === "" || description.length > 1024) throw invalid("frontmatter description must have 1-1024 chars");

  // NFKC folds compatibility look-alikes (fullwidth letters, non-breaking spaces) before matching.
  const folded = content.normalize("NFKC");
  const hit = SKILL_DENYLIST.find((d) => d.pattern.test(folded));
  if (hit !== undefined) throw invalid(`content refused by the denylist: ${hit.reason}`);
  return { name: expected.name, description, version, author_agent: expected.author };
}

/** SHA-256 (hex) of the normalized content; the same function is applied to the file in main. */
export async function skillContentSha(content: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content.replace(/\r\n/g, "\n")));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
