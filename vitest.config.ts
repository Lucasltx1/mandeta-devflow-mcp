import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

/** Test-only values (not real credentials). Secrets must be >= 32 chars (requireSecret). */
export const TEST_BINDINGS = {
  ALLOWED_USER_EMAIL: "owner@example.com",
  CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
  CF_ACCESS_AUD: "test-access-aud",
  GITHUB_REPO_OWNER: "acme",
  GITHUB_REPO_NAME: "app",
  GITHUB_DEFAULT_BRANCH: "main",
  MCP_AUTH_TOKEN: "test-mcp-token-0123456789abcdef0123456789",
  SESSION_SECRET: "test-session-secret-0123456789abcdef012345",
  PANEL_MASTER_KEY: "test-master-key-0123456789abcdef0123456789",
  GITHUB_WEBHOOK_SECRET: "test-webhook-secret-0123456789abcdef0123",
  GITHUB_TOKEN: "test-github-token-not-a-real-credential-0001",
  GITHUB_OAUTH_CLIENT_ID: "test-oauth-client-id",
  GITHUB_OAUTH_CLIENT_SECRET: "test-oauth-client-secret-0123456789abcdef",
  ALLOWED_GITHUB_USER_ID: "4242",
} as const;

const TEST_COMPATIBILITY_DATE = "2026-08-22";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // AI and Vectorize are remote-only; tests inject in-memory fakes instead.
        remoteBindings: false,
        miniflare: {
          // @cloudflare/vitest-pool-workers 0.23.0 (latest) bundles workerd 2026-08-15, older than
          // wrangler.jsonc's compatibility_date; tests run on the newest date that binary supports.
          compatibilityDate: TEST_COMPATIBILITY_DATE,
          bindings: { ...TEST_BINDINGS, TEST_MIGRATIONS: migrations },
        },
      }),
    ],
    test: {
      include: ["tests/**/*.test.ts"],
      setupFiles: ["./tests/setup.ts"],
    },
  };
});
