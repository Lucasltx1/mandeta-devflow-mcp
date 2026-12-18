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
