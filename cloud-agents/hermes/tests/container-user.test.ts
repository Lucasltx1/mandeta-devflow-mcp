import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Fast guards on the non-root contract. The behaviour itself (uid, capabilities, writable dirs,
// TLS trust, planted executables) is checked in the built image by scripts/image-test.sh in CI.
const RUN_HERMES = fileURLToPath(new URL("../run-hermes.sh", import.meta.url));
const DOCKERFILE = fileURLToPath(new URL("../Dockerfile", import.meta.url));
const INDEX = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const script = readFileSync(RUN_HERMES, "utf8");
const dockerfile = readFileSync(DOCKERFILE, "utf8");
const index = readFileSync(INDEX, "utf8");
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

/** Index of a needle that must be present exactly once, so a removed step fails the test. */
function at(text: string, needle: string): number {
  const first = text.indexOf(needle);
  expect(first, `missing: ${needle}`).toBeGreaterThan(-1);
  expect(text.indexOf(needle, first + 1), `more than once: ${needle}`).toBe(-1);
  return first;
}

const DROP = "exec /usr/bin/setpriv --reuid=\"$HERMES_USER\" --regid=\"$HERMES_USER\" --clear-groups";
const drop = at(script, DROP);
const rootPart = script.slice(0, drop);
const hermesPart = script.slice(drop);

describe("Hermes runs as the image's non-root user in the Cloudflare Container", () => {
  it("never opts into the root gateway", () => {
    for (const text of [script, dockerfile, index]) expect(text).not.toContain("HERMES_ALLOW_ROOT_GATEWAY");
  });

  it("pins a system-only PATH before the first privileged command", () => {
    const trusted = at(script, "PATH=/usr/sbin:/usr/bin:/sbin:/bin\n");
    expect(trusted).toBeLessThan(at(script, "/bin/cat \"$TLS_DIR/certifi-base.pem\" \"$CONTAINERS_CA\""));
    expect(trusted).toBeLessThan(at(script, "/bin/chown -Rh \"$HERMES_USER:$HERMES_USER\" \"$HERMES_HOME\""));
    expect(trusted).toBeLessThan(drop);
  });

  it("runs no Python and no bare command name as root", () => {
    expect(rootPart).not.toContain("python");
    const commands = rootPart
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .flatMap((line) => line.match(/^\s*(?:if \[|\[|exit|echo|export|set|cd|fi|else|[A-Z_]+=)/) ? [] : [line.trim()])
      .filter((line) => line !== "" && line !== "fi" && !line.startsWith("echo") && !line.startsWith("\""));
    for (const line of commands) expect(line, line).toMatch(/^\/(?:usr\/)?(?:s?bin)\//);
  });

  it("rebuilds the CA bundle and gives HERMES_HOME to hermes as root, before the drop", () => {
    expect(at(script, "/bin/mv -f \"$TLS_DIR/ca-bundle.pem.tmp\" \"$TLS_DIR/ca-bundle.pem\"")).toBeLessThan(drop);
    expect(at(script, "/bin/chown -Rh \"$HERMES_USER:$HERMES_USER\" \"$HERMES_HOME\"")).toBeLessThan(drop);
  });

  it("drops every capability and sets no_new_privs", () => {
    expect(hermesPart).toContain("--inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs");
  });

  it("starts hermes once, only after the drop, and writes inside HERMES_HOME only as hermes", () => {
    expect(at(script, "exec /opt/hermes/.venv/bin/hermes -z \"$1\"")).toBeGreaterThan(drop);
    expect(at(script, "/bin/cp /etc/hermes-cloud/config.yaml \"$HERMES_HOME/config.yaml\"")).toBeGreaterThan(drop);
    expect(at(script, "/bin/mkdir -p \"$XDG_RUNTIME_DIR\"")).toBeGreaterThan(drop);
  });

  it("keeps HOME and XDG_RUNTIME_DIR inside HERMES_HOME", () => {
    at(script, 'HOME="$HERMES_HOME"\n');
    at(script, 'XDG_RUNTIME_DIR="$HERMES_HOME/.runtime"\n');
    at(index, "HOME: HERMES_HOME,");
    at(index, "XDG_RUNTIME_DIR: `${HERMES_HOME}/.runtime`,");
  });

  it("points TLS clients at the prepared bundle, not at the Containers CA file", () => {
    at(index, 'const CA_BUNDLE = "/etc/hermes-cloud/tls/ca-bundle.pem";');
    at(index, "SSL_CERT_FILE: CA_BUNDLE,");
    at(index, "REQUESTS_CA_BUNDLE: CA_BUNDLE,");
    at(index, "CONTAINERS_CA: CA_PATH,");
    at(dockerfile, 'ln -sf /etc/hermes-cloud/tls/ca-bundle.pem "$bundle"');
  });

  it("fails the image build if the hermes user or setpriv is missing", () => {
    at(dockerfile, 'test "$(/usr/bin/id -u hermes)" = 10000');
    at(dockerfile, "test -x /usr/bin/setpriv");
    at(dockerfile, "chown hermes:hermes /workspace");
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
