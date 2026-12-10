import { defineConfig } from "vitest/config";

// Own config so Vitest does not walk up to the root devflow-cloud config (Workers pool, D1).
// The tested rules in src/policy.ts are pure and run in Node.
export default defineConfig({
  test: { include: ["tests/**/*.test.ts"], environment: "node" },
});
