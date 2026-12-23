import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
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
  GITHUB_WEBHOOK_SECRET: "test-webhook-secret-0123456789abcdef0123",
  GITHUB_TOKEN: "test-github-token-not-a-real-credential-0001",
} as const;

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // AI and Vectorize are remote-only; tests inject in-memory fakes instead.
        remoteBindings: false,
        miniflare: {
          bindings: { ...TEST_BINDINGS, TEST_MIGRATIONS: migrations },
          // wrangler.jsonc binds ROUTER to the deployed extensao-mcp Worker, which does not exist
          // locally. Tests that need the router inject their own fake; this stub only lets the
          // runtime start and answers like an unavailable router.
          // REDIRECTOR shows how the runtime itself treats a redirect (tests/orchestrator-watch.test.ts).
          serviceBindings: {
            ROUTER: () => new Response("router not available in tests", { status: 503 }),
            REDIRECTOR: () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
          },
        },
      }),
    ],
    test: {
      include: ["tests/**/*.test.ts"],
      setupFiles: ["./tests/setup.ts"],
    },
  };
});
