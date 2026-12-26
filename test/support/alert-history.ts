// What every AlertStore must do about retention; run against the memory store and DynamoDB Local.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ALERT_RETENTION_DAYS } from "../../src/domain/alert-retention.js";
import type { Alert } from "../../src/domain/types.js";
import type { AlertStore } from "../../src/store/types.js";

const DAY = 24 * 3600_000;
export const KEPT = 90 * DAY;
export const NOW = Date.parse("2027-06-01T12:00:00.000Z");

export const storedAlert = (id: string, monitor: string, at: number, extra: Partial<Alert> = {}): Alert => ({
  id,
  monitor,
  severity: "HIGH",
  at: new Date(at).toISOString(),
  network: "ethereum_mainnet",
  tx_hash: `0x${id}`,
  summary: `alert ${id}`,
  ...extra,
});

/** The store must not delete expired alerts itself (no TTL on the table): reads alone have to hide them. */
export function alertRetentionTests(open: () => AlertStore) {
  let store: AlertStore;
  let team: string;
  beforeEach(() => {
    store = open();
    team = `t${randomBytes(4).toString("hex")}`;
  });

  const ids = async (o: { monitor?: string; since?: number; limit?: number } = {}, now = NOW) =>
    (await store.list(team, { limit: 1000, now, ...o })).map((a) => a.id);
  const last = async (monitor: string, now = NOW) => (await store.summary(team, [monitor], now)).get(monitor)!;

  it("is 90 days", () => assert.equal(ALERT_RETENTION_DAYS, 90));

  it("returns an alert exactly 90 days old and not one a millisecond older, by team and by monitor", async () => {
    await store.record(team, storedAlert("edge", "A", NOW - KEPT));
    await store.record(team, storedAlert("past", "A", NOW - KEPT - 1));
    for (const o of [{}, { monitor: "A" }, { since: 0 }, { monitor: "A", since: NOW - 1000 * DAY }]) {
      assert.deepEqual(await ids(o), ["edge"], JSON.stringify(o));
      assert.deepEqual(await ids(o, NOW + 1), [], JSON.stringify(o));
    }
    assert.equal((await last("A")).lastAlertAt, new Date(NOW - KEPT).toISOString());
    assert.equal((await last("A", NOW + 1)).lastAlertAt, null);
  });

  it("a shorter since still applies", async () => {
    await store.record(team, storedAlert("1", "A", NOW - 2 * DAY));
    await store.record(team, storedAlert("2", "A", NOW - DAY));
    assert.deepEqual(await ids({ since: NOW - DAY }), ["2"]);
  });

  it("uses the clock when the caller passes no time", async () => {
    await store.record(team, storedAlert("old", "A", Date.now() - KEPT - DAY));
    await store.record(team, storedAlert("new", "A", Date.now() - DAY));
    assert.deepEqual(
      (await store.list(team, { limit: 10 })).map((a) => a.id),
      ["new"],
    );
  });

  it("hides expired alerts however pages fall, and fills the limit with kept ones", async () => {
    // 100 KB each, so either half is more than one 1 MB page.
    const summary = "x".repeat(100_000);
    const kept = Array.from({ length: 12 }, (_, i) => `k${i}`);
    for (const [i, id] of kept.entries()) {
      await store.record(team, storedAlert(id, "A", NOW - DAY - i * 1000, { summary }));
      await store.record(team, storedAlert(`x${i}`, "A", NOW - KEPT - DAY - i * 1000, { summary }));
    }
    for (const o of [{}, { monitor: "A" }]) {
      assert.deepEqual(await ids(o), kept);
      assert.deepEqual(await ids({ ...o, limit: 12 }), kept);
      assert.deepEqual(await ids({ ...o, limit: 5 }), kept.slice(0, 5));
    }
  });

  it("keeps the date of a quiet monitor's last alert after the alert has expired", async () => {
    const at = NOW - 200 * DAY;
    await store.record(team, storedAlert("1", "A", at));
    await store.recordLastAlert(team, "A", new Date(at).toISOString());
    assert.deepEqual(await last("A"), { lastAlertAt: new Date(at).toISOString(), alerts24h: 0 });
    assert.deepEqual(await ids(), [], "the date is not an alert");
    assert.equal((await last("B")).lastAlertAt, null);
  });

  it("only moves the date forward, whatever order the writes come in and in whatever form", async () => {
    const at = (days: number) => new Date(NOW - days * DAY).toISOString();
    await store.recordLastAlert(team, "A", at(150));
    await store.recordLastAlert(team, "A", at(120));
    await store.recordLastAlert(team, "A", at(150));
    await store.recordLastAlert(team, "A", at(120));
    assert.equal((await last("A")).lastAlertAt, at(120));
    // Later as text, earlier as a time.
    await store.recordLastAlert(team, "A", at(121).replace("T12:00:00.000Z", "T23:00:00+12:00"));
    assert.equal((await last("A")).lastAlertAt, at(120));
  });

  it("shows the newest alert still kept when the stored date is missing or behind it", async () => {
    await store.record(team, storedAlert("1", "A", NOW - 5 * DAY));
    assert.equal((await last("A")).lastAlertAt, new Date(NOW - 5 * DAY).toISOString(), "never stored");
    await store.recordLastAlert(team, "A", new Date(NOW - 100 * DAY).toISOString());
    assert.equal((await last("A")).lastAlertAt, new Date(NOW - 5 * DAY).toISOString(), "a later write was lost");
  });

  it("deletes every alert and last date of the team, those past 90 days too, and no other team's", async () => {
    const other = `${team}-other`;
    for (const t of [team, other]) {
      await store.record(t, storedAlert("1", "A", NOW - DAY));
      await store.record(t, storedAlert("old", "A", NOW - KEPT - 5 * DAY));
      for (const m of ["A", "gone"]) await store.recordLastAlert(t, m, new Date(NOW - 200 * DAY).toISOString());
    }
    assert.equal(await store.deleteAll(team), 4);
    assert.equal((await last("A")).lastAlertAt, null);
    assert.equal((await last("gone")).lastAlertAt, null);
    // At a time when it was still kept, the old alert is gone too, not only hidden.
    assert.deepEqual(await ids({}, NOW - KEPT), []);
    assert.equal(await store.deleteAll(team), 0);
    assert.equal(await store.deleteAll(other), 4);
  });

  it("forgets only the monitors named, only in that team, and is safe to repeat", async () => {
    const at = new Date(NOW - 100 * DAY).toISOString();
    for (const m of ["A", "B"]) await store.recordLastAlert(team, m, at);
    await store.recordLastAlert(`${team}-other`, "A", at);
    await store.forgetLastAlerts(team, []);
    await store.forgetLastAlerts(team, ["A", "never-alerted"]);
    await store.forgetLastAlerts(team, ["A"]);
    assert.equal((await last("A")).lastAlertAt, null);
    assert.equal((await last("B")).lastAlertAt, at);
    assert.equal((await store.summary(`${team}-other`, ["A"], NOW)).get("A")!.lastAlertAt, at);
  });
}
