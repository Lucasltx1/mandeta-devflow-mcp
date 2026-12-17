import { describe, expect, it } from "vitest";
import { parseAgentTokens } from "../src/auth";
import { ConfigError } from "../src/env";
import { accessDenial } from "../src/mcp/access";
import { HUMAN_AUTHOR } from "../src/services/command-interpreter";
import { agentFamily } from "../src/services/tiers";

const TOKEN = "t".repeat(40);

describe("HUMAN_AUTHOR (command without agent)", () => {
  it("has a family part that can never be an MCP_AGENT_TOKENS key", () => {
    expect(() => parseAgentTokens(JSON.stringify({ [agentFamily(HUMAN_AUTHOR)]: TOKEN }))).toThrow(ConfigError);
    expect(() => parseAgentTokens(JSON.stringify({ [HUMAN_AUTHOR]: TOKEN }))).toThrow(ConfigError);
  });

  it("keeps lowercase look-alikes and the legacy 'user' as ordinary families", () => {
    const tokens = parseAgentTokens(JSON.stringify({ user: TOKEN, operator: "o".repeat(40), human: "h".repeat(40) }));
    expect([...tokens.keys()]).toEqual(["user", "operator", "human"]);
  });

  it.each(["operator", "human", "user", "claude"])(
    "denies the human author to a '%s' agent credential in save_memory and command",
    (family) => {
      expect(accessDenial("save_memory", { author_agent: HUMAN_AUTHOR }, family)).toMatchObject({ code: "forbidden" });
      expect(accessDenial("command", { agent: HUMAN_AUTHOR }, family)).toMatchObject({ code: "forbidden" });
    },
  );

  it("still lets a credential act as its own family", () => {
    expect(accessDenial("save_memory", { author_agent: "operator" }, "operator")).toBeNull();
    expect(accessDenial("command", { agent: "claude:tests" }, "claude")).toBeNull();
  });
});
