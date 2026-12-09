// Runs tests/*.test.ts with node:test (native TypeScript type stripping).
// Usage: npm test [-- <filename filter>...], e.g. `npm test -- router`.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";

const filters = process.argv.slice(2);
const files = readdirSync("tests")
  .filter((name) => name.endsWith(".test.ts"))
  .filter((name) => filters.length === 0 || filters.some((filter) => name.includes(filter)))
  .map((name) => `tests/${name}`);

if (files.length === 0) {
  console.error(`No test files match: ${filters.join(", ") || "(all)"}`);
  process.exit(1);
}

const result = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
process.exit(result.status ?? 1);
