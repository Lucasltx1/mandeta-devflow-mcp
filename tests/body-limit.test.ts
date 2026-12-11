import { describe, expect, it } from "vitest";
import { boundRequestBody } from "../src/body-limit";

const URL_MCP = "https://devflow.test/mcp";

function streamed(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

describe("boundRequestBody", () => {
  it("passes a body within the cap through unchanged, headers included", async () => {
    const request = new Request(URL_MCP, { method: "POST", headers: { Authorization: "Bearer x", "Content-Type": "application/json" }, body: '{"a":1}' });
    const out = await boundRequestBody(request, 16);
    expect(out).toBeInstanceOf(Request);
    const bounded = out as Request;
    expect(await bounded.text()).toBe('{"a":1}');
    expect(bounded.method).toBe("POST");
    expect(bounded.headers.get("Content-Type")).toBe("application/json");
  });

  it("accepts a body of exactly the cap", async () => {
    const out = await boundRequestBody(new Request(URL_MCP, { method: "POST", body: "x".repeat(16) }), 16);
    expect(out).toBeInstanceOf(Request);
  });

  it("refuses with 413 when Content-Length declares more than the cap, without reading the body", async () => {
    const request = new Request(URL_MCP, { method: "POST", headers: { "Content-Length": "17" }, body: "x".repeat(17) });
    const out = await boundRequestBody(request, 16);
    expect(out).toBeInstanceOf(Response);
    expect((out as Response).status).toBe(413);
    expect(await (out as Response).json()).toEqual({ success: false, data: null, error: "payload_too_large: limit is 16 bytes" });
  });

  it("refuses with 413 a streamed body with no Content-Length once it passes the cap", async () => {
    const request = new Request(URL_MCP, { method: "POST", body: streamed(["x".repeat(10), "x".repeat(10)]) });
    expect(request.headers.get("Content-Length")).toBeNull();
    const out = await boundRequestBody(request, 16);
    expect((out as Response).status).toBe(413);
  });

  it("leaves a request without a body as it is", async () => {
    const request = new Request(URL_MCP, { method: "GET" });
    expect(await boundRequestBody(request, 16)).toBe(request);
  });
});
