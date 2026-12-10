import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The container image itself is only built by `wrangler deploy --dry-run` (needs Docker), and the
// Cloudflare path cannot run without Workers Paid. These checks pin the non-root contract.
const RUN_HERMES = fileURLToPath(new URL("../run-hermes.sh", import.meta.url));
const DOCKERFILE = fileURLToPath(new URL("../Dockerfile", import.meta.url));
const INDEX = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const script = readFileSync(RUN_HERMES, "utf8");
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

describe("Hermes runs as the image's non-root user in the Cloudflare Container", () => {
  it("never opts into the root gateway", () => {
    for (const file of [RUN_HERMES, DOCKERFILE, INDEX]) {
      expect(readFileSync(file, "utf8")).not.toContain("HERMES_ALLOW_ROOT_GATEWAY");
    }
  });

  it("starts hermes only after dropping to the hermes user", () => {
    const drop = script.indexOf("exec setpriv --reuid=\"$HERMES_USER\" --regid=\"$HERMES_USER\" --clear-groups");
    const hermes = script.indexOf("exec /opt/hermes/.venv/bin/hermes -z");
    expect(drop).toBeGreaterThan(-1);
    expect(hermes).toBeGreaterThan(drop);
    expect(script.match(/\/opt\/hermes\/\.venv\/bin\/hermes /g)).toHaveLength(1);
  });

  it("does the CA append and the chown as root, before the drop", () => {
    const drop = script.indexOf("exec setpriv");
    expect(script.indexOf('cat "$CONTAINERS_CA" >> "$bundle"')).toBeLessThan(drop);
    expect(script.indexOf('chown -Rh "$HERMES_USER:$HERMES_USER" "$HERMES_HOME"')).toBeLessThan(drop);
  });

  it("writes inside HERMES_HOME only as the hermes user", () => {
    const rootPart = script.slice(0, script.indexOf("exec setpriv"));
    expect(rootPart).not.toMatch(/cp [^\n]*\$HERMES_HOME/);
    expect(rootPart).not.toContain('mkdir -p "$XDG_RUNTIME_DIR"');
    expect(script.slice(script.indexOf("exec setpriv"))).toContain('mkdir -p "$XDG_RUNTIME_DIR"');
  });

  it("keeps HOME and XDG_RUNTIME_DIR inside HERMES_HOME", () => {
    expect(script).toContain('HOME="$HERMES_HOME"');
    expect(script).toContain('XDG_RUNTIME_DIR="$HERMES_HOME/.runtime"');
    const index = readFileSync(INDEX, "utf8");
    expect(index).toContain("HOME: HERMES_HOME,");
    expect(index).toContain("XDG_RUNTIME_DIR: `${HERMES_HOME}/.runtime`,");
  });

  it("fails the image build if the hermes user or setpriv is missing", () => {
    const dockerfile = readFileSync(DOCKERFILE, "utf8");
    expect(dockerfile).toContain("&& id hermes");
    expect(dockerfile).toContain("&& command -v setpriv");
    expect(dockerfile).toContain("&& chown hermes:hermes /workspace");
  });

  it.skipIf(isRoot)("refuses to start when not root, since it could not install the CA", () => {
    const result = spawnSync("sh", [RUN_HERMES, "prompt"], {
      env: { PATH: process.env.PATH ?? "", HERMES_HOME: "/nonexistent-hermes-home" },
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("must start as root");
  });

  it("rejects a call without exactly one prompt", () => {
    const result = spawnSync("sh", [RUN_HERMES], { env: { PATH: process.env.PATH ?? "" }, encoding: "utf8" });
    expect(result.status).toBe(64);
    expect(result.stderr).toContain("usage: run-hermes <prompt>");
  });
});
