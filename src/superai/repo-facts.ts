/**
 * Facts about this repository that Hermes and the reviewer cannot guess (super-ai-model FR 5/6).
 * Without them they judged relevance from a one-line stack description, and lessons about the MCP
 * TypeScript SDK 2.x (the repo is on 1.x) or about Containers with the default scheduling policy
 * (ours uses durable_object) were promoted.
 *
 * Dependencies come from the package.json files, bundled at build time, so the facts always match
 * the deployed commit. Configuration facts come from the wrangler.jsonc files, which are not JSON
 * (comments); a test checks each claim below against those files.
 */
import rootPackage from "../../package.json";
import extensionPackage from "../../extensao-mcp/package.json";
import hermesPackage from "../../cloud-agents/hermes/package.json";

interface PackageJson {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
}

const PACKAGES: readonly (readonly [string, PackageJson])[] = [
  ["root", rootPackage as PackageJson],
  ["extensao-mcp", extensionPackage as PackageJson],
  ["cloud-agents/hermes", hermesPackage as PackageJson],
];

/** Package name -> every version range declared for it, in any of the repo's package.json files. */
export const DECLARED: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, string[]>();
  for (const [, pkg] of PACKAGES) {
    for (const [name, range] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
      const ranges = map.get(name) ?? [];
      if (!ranges.includes(range)) ranges.push(range);
      map.set(name, ranges);
    }
  }
  return map;
})();

/** Claims checked against the wrangler.jsonc files by tests/superai-repo-facts.test.ts. */
export const CONFIG_FACTS = [
  "Every wrangler.jsonc sets compatibility_date explicitly, so a change to wrangler's default compatibility date does not affect this repo.",
  'The only Container (cloud-agents/hermes) uses scheduling_policy "durable_object", not the default policy.',
  "Configuration files are wrangler.jsonc; there is no wrangler.toml.",
  "R2 holds the V3 run artifacts, only through the Worker binding V3_ARTIFACTS (src/services/artifacts.ts); R2 custom domains and the R2 REST API are not used.",
] as const;

/** One prompt paragraph with the declared dependencies and the configuration facts. */
export const REPO_FACTS = [
  `Declared dependencies (package.json of root, extensao-mcp and cloud-agents/hermes): ${[...DECLARED]
    .map(([name, ranges]) => `${name} ${ranges.join(" / ")}`)
    .join(", ")}.`,
  "A lesson about another major version of these packages does not apply to this repo.",
  ...CONFIG_FACTS,
].join("\n");

/** Names the model uses for declared packages, beyond the package name itself. */
const ALIASES: Readonly<Record<string, readonly string[]>> = {
  "@modelcontextprotocol/sdk": ["MCP TypeScript SDK", "MCP SDK", "modelcontextprotocol/sdk"],
  typescript: ["TypeScript"],
};

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** Major version of a declared range such as "^1.32.2" or "4.171.1"; null when it has none. */
export function majorOf(range: string): number | null {
  const match = /(\d+)\.\d+/.exec(range);
  return match === null ? null : Number(match[1]);
}

const MATCHERS = [...DECLARED].map(([name, ranges]) => {
  const names = [name, ...(ALIASES[name] ?? [])].map(escapeRegExp).join("|");
  return {
    name,
    majors: new Set(ranges.map(majorOf).filter((m): m is number => m !== null)),
    // "<name> 2.6.0", "<name>@2.6.0", "<name> v2", "<name> from version 2.1.0".
    pattern: new RegExp(`(?:^|[^\\w@/-])(?:${names})(?:\\s+(?:from|to|version|v))*\\s*@?v?(\\d+)\\.\\d+`, "gi"),
  };
});

/**
 * The first mention of a declared package at a major version this repo does not declare, e.g.
 * "@modelcontextprotocol/sdk 2.x (declared 1.x)"; null when every mention matches.
 */
export function foreignVersion(text: string): string | null {
  for (const matcher of MATCHERS) {
    for (const match of text.matchAll(matcher.pattern)) {
      const major = Number(match[1]);
      if (matcher.majors.size > 0 && !matcher.majors.has(major)) {
        return `${matcher.name} ${major}.x (declared ${[...matcher.majors].map((m) => `${m}.x`).join(" / ")})`;
      }
    }
  }
  return null;
}

/**
 * GitHub repositories whose releases map to a declared package. `sharedLine`: every package the
 * repo releases follows the same major line (the MCP SDK 2.x ships as @modelcontextprotocol/server,
 * client, ...), so an undeclared package name there still belongs to the declared package's line.
 */
const RELEASE_REPOS: Readonly<Record<string, { readonly pkg: string; readonly sharedLine: boolean }>> = {
  "modelcontextprotocol/typescript-sdk": { pkg: "@modelcontextprotocol/sdk", sharedLine: true },
  "cloudflare/workers-sdk": { pkg: "wrangler", sharedLine: false },
  "microsoft/typescript": { pkg: "typescript", sharedLine: false },
  "colinhacks/zod": { pkg: "zod", sharedLine: false },
  "vitest-dev/vitest": { pkg: "vitest", sharedLine: false },
};

/** The declared package a name refers to (the package name or one of its aliases), or null. */
function declaredPackage(name: string): string | null {
  const wanted = name.trim().toLowerCase();
  for (const pkg of DECLARED.keys()) {
    if ([pkg, ...(ALIASES[pkg] ?? [])].some((candidate) => candidate.toLowerCase() === wanted)) return pkg;
  }
  return null;
}

/** "owner/repo" of a GitHub releases feed url, lower case; null for any other url. */
function releaseRepo(sourceUrl: string): string | null {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases(?:[/.?]|$)/i.exec(sourceUrl);
  return match?.[1]?.toLowerCase() ?? null;
}

/**
 * True when a release title ("1.32.3", "v2.6.0", "TypeScript 6.0.3", "@modelcontextprotocol/server@2.6.0")
 * is on a major line this repo does not declare. Titles without a version, or naming a package the
 * repo neither declares nor ties to the feed's line, are kept: only a known mismatch is dropped.
 */
export function isForeignRelease(title: string, sourceUrl: string): boolean {
  const match = /^\s*(?:(.+?)[@/\s])?v?(\d+)\.\d+/.exec(title);
  if (match === null) return false;
  const [, name, majorText] = match;
  const line = RELEASE_REPOS[releaseRepo(sourceUrl) ?? ""];
  const pkg = name === undefined ? (line?.pkg ?? null) : (declaredPackage(name) ?? (line?.sharedLine === true ? line.pkg : null));
  if (pkg === null) return false;
  const majors = new Set((DECLARED.get(pkg) ?? []).map(majorOf).filter((m): m is number => m !== null));
  return majors.size > 0 && !majors.has(Number(majorText));
}
