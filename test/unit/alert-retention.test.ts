import assert from "node:assert/strict";
import { alertExpiresAt } from "../../src/domain/alert-retention.js";
import { bestEffort } from "../../src/best-effort.js";
import { MemoryAlertStore } from "../../src/store/memory.js";
import { alertRetentionTests } from "../support/alert-history.js";

describe("alert retention: memory store", () => alertRetentionTests(() => new MemoryAlertStore()));

describe("alertExpiresAt", () => {
  it("is 90 days after the alert's own time, in epoch seconds, never early", () => {
    assert.equal(alertExpiresAt("1970-01-01T00:00:00Z"), 90 * 86_400);
    assert.equal(alertExpiresAt("1970-01-01T02:00:00+02:00"), 90 * 86_400);
    assert.equal(alertExpiresAt("1970-01-01T00:00:00.001Z"), 90 * 86_400 + 1);
    assert.throws(() => alertExpiresAt("soon"), /not a date/);
  });
});

describe("bestEffort", () => {
  it("answers null when the write finishes, and the reason when it fails, throws or hangs", async () => {
    assert.equal(await bestEffort(async () => {}, 1000), null);
    assert.equal((await bestEffort(() => Promise.reject(new Error("no")), 1000))?.message, "no");
    const throws = () => {
      throw new Error("at once");
    };
    assert.equal((await bestEffort(throws, 1000))?.message, "at once");
    assert.match((await bestEffort(() => new Promise(() => {}), 5))!.message, /5 ms/);
  });
});
