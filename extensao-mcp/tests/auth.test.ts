import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isAdmin, unauthorized } from "../src/services/auth.ts";
import type { WorkerEnv } from "../src/types.ts";

const env = { ADMIN_TOKEN: "s3cret-admin-token" } as unknown as WorkerEnv;

function req(authorization?: string): Request {
  return new Request("http://worker/x", authorization === undefined ? {} : { headers: { Authorization: authorization } });
}

describe("admin bearer auth", () => {
  it("accepts the exact bearer token", () => {
    assert.equal(isAdmin(req("Bearer s3cret-admin-token"), env), true);
  });

  it("rejects missing, wrong, prefix, longer and same-length tokens", () => {
    for (const header of [undefined, "", "Bearer", "Bearer ", "Bearer s3cret-admin-toke",
      "Bearer s3cret-admin-tokenX", "Bearer s3cret-admin-tokeN", "bearer s3cret-admin-token",
      "Basic s3cret-admin-token"]) {
      assert.equal(isAdmin(req(header), env), false, String(header));
    }
  });

  it("is closed when ADMIN_TOKEN is not configured, even for 'Bearer undefined'", () => {
    const none = {} as unknown as WorkerEnv;
    assert.equal(isAdmin(req("Bearer undefined"), none), false);
    assert.equal(isAdmin(req("Bearer "), { ADMIN_TOKEN: "" } as unknown as WorkerEnv), false);
  });

  it("answers 401 with a Bearer challenge", async () => {
    const res = unauthorized();
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("WWW-Authenticate"), "Bearer");
    assert.deepEqual(await res.json(), { error: "Unauthorized" });
  });
});
