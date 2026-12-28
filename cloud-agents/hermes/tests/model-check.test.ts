import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NIM_CHAT_URL, checkModel, configuredModel, toolCallProblem } from "../src/model-check";

const KEY = "nvapi-test-key";
const MODEL = "nvidia/some-model";
const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
const reply = (name = "get_weather", args = '{"city":"Sao Paulo"}') => ({
  choices: [{ message: { tool_calls: [{ function: { name, arguments: args } }] } }],
});

function fake(...answers: (() => Response)[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const waits: number[] = [];
  const deps = {
    fetcher: async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const answer = answers[Math.min(calls.length, answers.length) - 1];
      if (answer === undefined) throw new Error("no answer");
      return answer();
    },
    sleep: async (ms: number) => void waits.push(ms),
  };
  return { deps, calls, waits };
}
const status = (code: number) => () => new Response(`secret body ${KEY}`, { status: code });

describe("configuredModel", () => {
  it("reads model.default from the real config, also with CRLF", () => {
    const yaml = read("../hermes-config.yaml");
    expect(configuredModel(yaml)).toMatch(/^nvidia\/[a-z0-9.-]+$/);
    expect(configuredModel(yaml.replace(/\r?\n/g, "\r\n"))).toBe(configuredModel(yaml));
  });

  it("fails when the model is missing, instead of taking another section's default", () => {
    expect(() => configuredModel('model:\n  provider: "nvidia"\nother:\n  default: "x"\n')).toThrow("model.default");
  });
});

describe("checkModel", () => {
  it("passes on a valid tool call, sending the key only as the bearer to NIM", async () => {
    const f = fake(() => Response.json(reply()));
    await checkModel(f.deps, MODEL, KEY);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.url).toBe(NIM_CHAT_URL);
    expect(f.calls[0]?.init).toMatchObject({ redirect: "error", headers: { Authorization: `Bearer ${KEY}` } });
    expect(String(f.calls[0]?.init.body)).toContain(MODEL);
    expect(String(f.calls[0]?.init.body)).not.toContain(KEY);
  });

  it.each([
    [404, "account cannot use the model"],
    [401, "refused the key"],
    [403, "refused the key"],
    [400, "HTTP 400"],
  ])("stops at once on HTTP %i, without printing the key or the body", async (code, message) => {
    const f = fake(status(code));
    const error = await checkModel(f.deps, MODEL, KEY).catch((e: Error) => e);
    expect(String(error)).toContain(message);
    expect(String(error)).toContain(MODEL);
    expect(String(error)).not.toContain(KEY);
    expect(f.calls).toHaveLength(1);
  });

  it("retries a transient failure and then passes", async () => {
    const f = fake(status(503), () => { throw new TypeError("network"); }, () => Response.json(reply()));
    await checkModel(f.deps, MODEL, KEY);
    expect(f.calls).toHaveLength(3);
    expect(f.waits).toHaveLength(2);
  });

  it("gives up after three transient failures", async () => {
    const f = fake(status(429));
    await expect(checkModel(f.deps, MODEL, KEY)).rejects.toThrow("HTTP 429");
    expect(f.calls).toHaveLength(3);
  });

  it("refuses a model that answers without using the tool", async () => {
    const f = fake(() => Response.json({ choices: [{ message: { content: "It is sunny." } }] }));
    await expect(checkModel(f.deps, MODEL, KEY)).rejects.toThrow("without a tool call");
    expect(f.calls).toHaveLength(1);
  });

  it("needs a key before calling", async () => {
    const f = fake(() => Response.json(reply()));
    await expect(checkModel(f.deps, MODEL, " ")).rejects.toThrow("NVIDIA_API_KEY is not set");
    expect(f.calls).toHaveLength(0);
  });
});

describe("toolCallProblem", () => {
  it.each([[reply("other")], [reply("get_weather", '{"city":"Rio"}')], [reply("get_weather", "{bad")], [reply("get_weather", "null")], [null], [{ choices: [] }]])("refuses %j", (body) => {
    expect(toolCallProblem(body)).not.toBeNull();
  });
});

describe("hermes-agent-run.yml", () => {
  it("runs the turn only from main and after the model check, which gets no DevFlow token", () => {
    const yaml = read("../../../.github/workflows/hermes-agent-run.yml").replace(/\r\n/g, "\n");
    const [check = "", run = ""] = yaml.slice(yaml.indexOf("\n  check-model:")).split("\n  run:");
    expect(check).toContain("node scripts/check-model.mjs");
    expect(check).not.toContain("HERMES_DEVFLOW_TOKEN");
    expect(run).toContain("needs: check-model");
    expect(run).toContain("if: github.ref == 'refs/heads/main'");
  });
});
