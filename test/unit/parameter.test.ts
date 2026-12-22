import assert from "node:assert/strict";
import { resolveSecretKey } from "../../src/secrets/parameter.js";

describe("LOOKOUT_SECRET_KEY from SSM", () => {
  it("reads the named parameter when the key is not set directly", async () => {
    const asked: string[] = [];
    const env = await resolveSecretKey(
      { LOOKOUT_SECRET_KEY_PARAMETER: "/lookout-staging/api/secret-key" },
      async (n) => {
        asked.push(n);
        return "a2V5";
      },
    );
    assert.deepEqual(asked, ["/lookout-staging/api/secret-key"]);
    assert.equal(env.LOOKOUT_SECRET_KEY, "a2V5");
  });

  it("leaves a directly set key alone and does not call SSM", async () => {
    const env = await resolveSecretKey({ LOOKOUT_SECRET_KEY: "ZGlyZWN0", LOOKOUT_SECRET_KEY_PARAMETER: "/x" }, () =>
      Promise.reject(new Error("must not be called")),
    );
    assert.equal(env.LOOKOUT_SECRET_KEY, "ZGlyZWN0");
  });

  it("does nothing without a parameter name", async () => {
    const env = await resolveSecretKey({}, () => Promise.reject(new Error("must not be called")));
    assert.equal(env.LOOKOUT_SECRET_KEY, undefined);
  });
});
