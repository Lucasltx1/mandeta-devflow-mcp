/**
 * Checks, before a Hermes turn, that the configured model answers with a tool call for this key.
 * Used by scripts/check-model.mjs. A catalog entry is not enough: NIM answers 404 when the account
 * cannot use a model that /v1/models still lists.
 */
export const NIM_CHAT_URL = "https://integrate.api.nvidia.com/v1/chat/completions";
const TIMEOUT_MS = 60_000;
const ATTEMPTS = 3;
const RETRY_DELAY_MS = 5_000;
const CITY = "Sao Paulo";

/** `model.default` of hermes-config.yaml: the only place that names the model. */
export function configuredModel(yaml: string): string {
  const model = /^model:[ \t]*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+default:[ \t]*"([^"\r\n]+)"/m.exec(yaml)?.[1];
  if (model === undefined) throw new Error('hermes-config.yaml has no model.default: "<id>"');
  return model;
}

/** Why the reply does not prove tool calling, or null when it does. */
export function toolCallProblem(body: unknown): string | null {
  try {
    const { choices } = body as { choices: { message: { tool_calls?: { function: { name: string; arguments: string } }[] } }[] };
    const call = choices[0]?.message.tool_calls?.[0]?.function;
    if (call === undefined) return "it answered without a tool call";
    const args = JSON.parse(call.arguments) as { city?: unknown } | null;
    return call.name === "get_weather" && args?.city === CITY ? null : "its tool call has the wrong name or arguments";
  } catch {
    return "its reply is not a valid tool call";
  }
}

function httpProblem(status: number): string {
  if (status === 401 || status === 403) return `HTTP ${status}: NVIDIA refused the key; save a valid HERMES_NVIDIA_API_KEY`;
  if (status === 404) return "HTTP 404: this NVIDIA account cannot use the model; change model.default in hermes-config.yaml";
  return `HTTP ${status}`;
}

export interface ModelCheckDeps {
  readonly fetcher: (url: string, init: RequestInit) => Promise<Response>;
  readonly sleep: (ms: number) => Promise<void>;
}

/** Throws with the reason when the model cannot be used. Never includes the key or the reply body. */
export async function checkModel(deps: ModelCheckDeps, model: string, key: string): Promise<void> {
  if (key.trim() === "") throw new Error("NVIDIA_API_KEY is not set");
  let problem = "";
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    if (attempt > 1) await deps.sleep(RETRY_DELAY_MS);
    let response: Response;
    try {
      response = await deps.fetcher(NIM_CHAT_URL, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: `Call get_weather for ${CITY}.` }],
          tools: [
            {
              type: "function",
              function: {
                name: "get_weather",
                description: "Get the weather for a city.",
                parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false },
              },
            },
          ],
          tool_choice: "auto",
          temperature: 0,
          max_tokens: 2048,
          stream: false,
        }),
      });
      if (response.ok) {
        const invalid = toolCallProblem(await response.json());
        if (invalid === null) return;
        throw new Error(`${model}: ${invalid}`);
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith(`${model}: `)) throw error;
      problem = "no valid answer from NVIDIA (network, timeout or invalid JSON)";
      continue;
    }
    problem = httpProblem(response.status);
    if (response.status !== 429 && response.status < 500) break;
  }
  throw new Error(`${model}: ${problem}`);
}
