// The router keeps the date of each monitor's latest alert for after the alert has expired, and nothing about
// that write may stop, fail or hold up an alert.
import assert from "node:assert/strict";
import { LAST_ALERT_WAIT_MS } from "../../src/alerts/router.js";
import { silentLogger } from "../../src/log.js";
import { DISCORD_A, TX, alert, harness, json, redeliver, sqsEvent } from "./support.js";

const teams = {
  acme: {
    channels: { ops: { type: "discord" as const, url: DISCORD_A } },
    monitors: { "big-transfer": ["ops"], quiet: [] as string[] },
  },
};
const at = (minute: number) => `2026-12-01T12:${String(minute).padStart(2, "0")}:00.000Z`;
/** Read long after every alert here has expired, so only a stored date can answer. */
const YEAR_LATER = Date.parse("2027-12-01T00:00:00Z");

describe("alert router: last-alert dates", () => {
  const setup = async (warnings: unknown[] = []) => {
    const h = await harness({ teams, logger: { ...silentLogger, warn: (msg, f) => warnings.push({ msg, ...f }) } });
    h.http.discordOk(DISCORD_A);
    const last = async (monitor = "big-transfer") =>
      (await h.history.summary("acme", [monitor], YEAR_LATER)).get(monitor)!.lastAlertAt;
    return { h, last };
  };

  it("stores the latest date, one write per monitor in a batch, whatever order the alerts come in", async () => {
    const { h, last } = await setup();
    const writes: unknown[][] = [];
    const real = h.history.recordLastAlert.bind(h.history);
    h.history.recordLastAlert = (...a) => (writes.push(a), real(...a));
    await h.router(
      sqsEvent(
        alert({ occurred_at: at(5), tx_hash: TX(1) }),
        alert({ occurred_at: at(9), tx_hash: TX(2) }),
        alert({ occurred_at: at(7), tx_hash: TX(3) }),
        alert({ occurred_at: at(1), tx_hash: TX(4), monitor: "quiet" }),
      ),
    );
    assert.deepEqual(writes, [
      ["acme", "big-transfer", at(9)],
      ["acme", "quiet", at(1)],
    ]);
    await h.router(sqsEvent(alert({ occurred_at: at(2), tx_hash: TX(5) })));
    assert.equal(await last(), at(9), "a late alert does not move it back");
    assert.equal(await last("quiet"), at(1), "a monitor with no channel has a date too");
  });

  it("stores no date for a monitor deleted before its alert arrived", async () => {
    const { h, last } = await setup();
    await h.router(sqsEvent(alert({ monitor: "gone" })));
    assert.equal(h.historyOf("acme").length, 1);
    assert.equal(await last("gone"), null);
  });

  it("delivers and accepts the record when the write fails, and the next alert repairs the date", async () => {
    for (const fail of [
      () => Promise.reject(new Error("table down: big-transfer")),
      () => {
        throw new TypeError("at once");
      },
    ]) {
      const warnings: any[] = [];
      const { h, last } = await setup(warnings);
      const real = h.history.recordLastAlert.bind(h.history);
      h.history.recordLastAlert = fail;
      const event = sqsEvent(alert({ occurred_at: at(1) }));
      assert.deepEqual((await h.router(event)).batchItemFailures, []);
      assert.equal(h.http.to(DISCORD_A).length, 1);
      assert.equal(await last(), null);
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].msg, "last alert date not stored");
      assert.match(warnings[0].error, /^internal (Error|TypeError)$/, "the cause's name, not its text");
      h.history.recordLastAlert = real;
      await h.router(sqsEvent(alert({ occurred_at: at(2), tx_hash: TX(2) })));
      assert.equal(await last(), at(2));
    }
  });

  it("delivers without waiting for a write that hangs, and gives up on it within its limit", async () => {
    const warnings: any[] = [];
    const { h } = await setup(warnings);
    h.history.recordLastAlert = () => new Promise(() => {});
    const began = Date.now();
    let deliveredAfter = Infinity;
    h.http.route(DISCORD_A, () => {
      deliveredAfter = Date.now() - began;
      return json(200, { id: "m1" });
    });
    assert.deepEqual((await h.router(sqsEvent(alert()))).batchItemFailures, []);
    const took = Date.now() - began;
    assert.ok(deliveredAfter < LAST_ALERT_WAIT_MS / 2, `delivered after ${deliveredAfter} ms`);
    assert.ok(took < LAST_ALERT_WAIT_MS + 1000, `returned after ${took} ms`);
    assert.deepEqual(
      warnings.map((w) => [w.msg, w.error]),
      [["last alert date not stored", "internal TimedOut"]],
      "told apart from a write that was refused",
    );
  });

  it("does not wait at all when the invocation is out of time", async () => {
    const { h } = await setup();
    h.history.recordLastAlert = () => new Promise(() => {});
    const began = Date.now();
    await h.router(sqsEvent(alert()), { getRemainingTimeInMillis: () => 1000 });
    assert.ok(Date.now() - began < LAST_ALERT_WAIT_MS / 2);
  });

  it("stores the date again when a record is redelivered after a failure", async () => {
    const { h, last } = await setup();
    const real = h.history.recordLastAlert.bind(h.history);
    h.history.recordLastAlert = () => Promise.reject(new Error("down"));
    const lookup = h.channels.monitorChannels.bind(h.channels);
    h.channels.monitorChannels = () => Promise.reject(new Error("down"));
    const event = sqsEvent(alert({ occurred_at: at(3) }));
    assert.equal((await h.router(event)).batchItemFailures.length, 1);
    h.channels.monitorChannels = lookup;
    h.history.recordLastAlert = real;
    assert.deepEqual((await h.router(redeliver(event))).batchItemFailures, []);
    assert.equal(await last(), at(3));
    assert.equal(h.historyOf("acme").length, 1);
  });
});
