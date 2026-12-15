import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const project = process.argv[2];
if (!/^[a-z0-9-]{1,100}$/.test(project ?? "")) throw new Error("Expected one project slug");
const families = [
  "codex", "claude", "antigravity", "copilot", "hermes",
  "5ire", "amp", "auggie", "autopilot", "cline", "codebuddy", "continue", "crush",
  "cursor", "devin-desktop", "factory-droid", "goose", "junie", "kilo", "kiro",
  "mistral-vibe", "opencode", "pi", "qoder", "qwen-code", "warp", "zed",
];
const workers = new Set();
for (const family of families) {
  const prefix = "DEVFLOW_" + family.toUpperCase().replaceAll("-", "_");
  if (!process.env[prefix + "_TOKEN"] || (family !== "copilot" && !process.env[prefix + "_EXECUTOR"])) {
    console.log(family + " offline");
    continue;
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SystemRoot|TEMP|TMP|LANG|XDG_CONFIG_HOME)$/i.test(key) ||
    key === prefix + "_TOKEN" || key === prefix + "_EXECUTOR"));
  const child = spawn(process.execPath, [fileURLToPath(new URL("./executor.mjs", import.meta.url)), family, project, "watch"],
    { env, stdio: "inherit", windowsHide: true });
  workers.add(child);
  child.once("exit", code => {
    workers.delete(child);
    if (code) process.exitCode = 1;
  });
}
if (!workers.size) process.exitCode = 1;
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {
  for (const child of workers) child.kill();
});
