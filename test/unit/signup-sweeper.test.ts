// The hourly sweep of unclaimed teams past delete_at, on the memory stores (DynamoDB Local: test/dynamo).
import assert from "node:assert/strict";
import { handlerOf, signupSweeperFromEnv } from "../../src/signup/sweeper.js";
import { MemoryStores } from "../../src/store/memory.js";
import { signupSweeperTests } from "../support/signup-sweeper.js";

describe("signup sweeper", () => {
  signupSweeperTests(() => new MemoryStores());

  it("the Lambda handler gives the sweep the time its invocation has left", async () => {
    let left: number | undefined;
    const handler = handlerOf(() => async (remainingMs) => {
      left = remainingMs?.();
      return { removed: 0, failed: 0, unfinished: 0 };
    });
    await handler({}, { getRemainingTimeInMillis: () => 1234 });
    assert.equal(left, 1234);
    await handler();
    assert.equal(left, undefined);
  });

  it("does not start without both tables", () => {
    assert.throws(() => signupSweeperFromEnv({ LOOKOUT_ALERTS_TABLE: "a" }), /LOOKOUT_TEAMS_TABLE/);
    assert.throws(() => signupSweeperFromEnv({ LOOKOUT_TEAMS_TABLE: "t" }), /LOOKOUT_ALERTS_TABLE/);
  });
});
