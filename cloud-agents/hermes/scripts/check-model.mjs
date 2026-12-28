// Fails early when the model of hermes-config.yaml cannot be used with this key
// (.github/workflows/hermes-agent-run.yml). Env: NVIDIA_API_KEY. Exit 1 with the reason on stderr.
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { checkModel, configuredModel } from "../src/model-check.ts";

try {
  const model = configuredModel(readFileSync(new URL("../hermes-config.yaml", import.meta.url), "utf8"));
  await checkModel({ fetcher: fetch, sleep }, model, process.env.NVIDIA_API_KEY ?? "");
  process.stdout.write(`check-model: ${model} answers with tool calls\n`);
} catch (error) {
  process.stderr.write(`::error::check-model: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
