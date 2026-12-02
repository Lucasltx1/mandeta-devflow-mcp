import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

declare global {
  namespace Cloudflare {
    interface Env {
      // Optional so the app's own env type (AppEnv) stays assignable to Env in DO helpers.
      TEST_MIGRATIONS?: import("cloudflare:test").D1Migration[];
    }
  }
}

if (env.TEST_MIGRATIONS === undefined) throw new Error("TEST_MIGRATIONS binding missing: check vitest.config.ts");

// Idempotent: migrations already applied are recorded in d1_migrations and skipped.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
