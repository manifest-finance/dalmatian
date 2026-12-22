// Envelope validation against the committed fixtures, the way the engine's output is tested
// alert.v1: every valid fixture passes, every invalid one fails with an error.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { validateEnvelope } from "../../src/alerts/envelope.js";
import { discordAlert, slackAlert, webhookPayload } from "../../src/alerts/render.js";
import { alertId, toHistoryAlert } from "../../src/alerts/types.js";
import { alert } from "./support.js";

const dir = (kind: string) => new URL(`../../schema/fixtures/${kind}/`, import.meta.url);
const fixtures = (kind: string) =>
  readdirSync(dir(kind))
    .filter((f) => f.endsWith(".json"))
    .map((f) => ({ name: f, body: JSON.parse(readFileSync(new URL(f, dir(kind)), "utf8")) }));

describe("lookout.alert.v1 envelope", () => {
  const valid = fixtures("valid");
  const invalid = fixtures("invalid");

  it("has fixtures of both kinds", () => {
    assert.ok(valid.length >= 4, "valid fixtures");
    assert.ok(invalid.length >= 10, "invalid fixtures");
  });

  for (const f of valid) {
    it(`accepts ${f.name}`, () => {
      const r = validateEnvelope(f.body);
      assert.equal(r.ok, true, r.ok ? "" : r.errors.join("; "));
    });
  }

  for (const f of invalid) {
    it(`rejects ${f.name}`, () => {
      const r = validateEnvelope(f.body);
      assert.equal(r.ok, false);
      if (!r.ok) assert.ok(r.errors.length > 0);
    });
  }

  it("rejects non-objects", () => {
    for (const v of [null, 1, "x", [], undefined]) assert.equal(validateEnvelope(v).ok, false);
  });

  it("rejects an alert missing each required field", () => {
    for (const k of ["team_id", "monitor", "tx_hash", "severity", "summary"] as const) {
      const e: Record<string, unknown> = { ...alert() };
      delete e[k];
      assert.equal(validateEnvelope(e).ok, false, k);
    }
  });

  it("checks calendar dates: day of month, leap years, time and offset ranges", () => {
    const at = (occurred_at: string) => validateEnvelope(alert({ occurred_at })).ok;
    for (const ok of [
      "2028-02-29T00:00:00Z",
      "2000-02-29T00:00:00Z",
      "2026-04-30T23:59:59+14:00",
      "2026-01-31T00:00:00-23:59",
    ]) {
      assert.equal(at(ok), true, ok);
    }
    for (const bad of [
      "2026-02-29T00:00:00Z",
      "2026-02-30T00:00:00Z",
      "2100-02-29T00:00:00Z",
      "2026-04-31T00:00:00Z",
      "2026-00-10T00:00:00Z",
      "2026-01-00T00:00:00Z",
      "2026-01-01T24:00:00Z",
      "2026-01-01T23:59:60Z",
      "2026-01-01T00:00:00+24:00",
      "2026-01-01T00:00:00+05:60",
    ]) {
      assert.equal(at(bad), false, bad);
    }
  });

  it("rejects an impossible date that matches the pattern", () => {
    assert.equal(validateEnvelope(alert({ occurred_at: "2026-13-45T25:61:00Z" })).ok, false);
  });

  it("derives one id per (team, monitor, tx, log_index), case-insensitive in the hash", () => {
    const a = alert();
    assert.equal(alertId(a), alertId({ ...a, tx_hash: a.tx_hash.toUpperCase().replace("0X", "0x") }));
    assert.notEqual(alertId(a), alertId({ ...a, log_index: 1 }));
    assert.notEqual(alertId(a), alertId({ ...a, team_id: "globex" }));
    assert.notEqual(alertId(a), alertId({ ...a, monitor: "other" }));
    assert.notEqual(alertId(a), alertId({ ...a, tx_hash: a.tx_hash.replace(/1$/, "2") }));
  });

  it("gives a match with no event one id per (team, monitor, tx), distinct from any log's", () => {
    const { log_index: _, ...call } = alert();
    assert.equal(validateEnvelope(call).ok, true);
    assert.equal(alertId(call), alertId({ ...call }));
    assert.notEqual(alertId(call), alertId(alert({ log_index: 0 })));
    assert.notEqual(alertId(call), alertId({ ...call, monitor: "other" }));
    assert.equal("log_index" in toHistoryAlert(call), false);
  });

  it("renders a match with no event without a log index, on every channel type", () => {
    const { log_index: _, ...call } = alert();
    assert.doesNotMatch(JSON.stringify(discordAlert(call)), /Log index|undefined/);
    assert.doesNotMatch(JSON.stringify(slackAlert(call)), /log |undefined/);
    assert.equal("log_index" in webhookPayload(call), false);
    assert.match(JSON.stringify(discordAlert(alert())), /Log index/);
  });

  it("shows the monitor's reason on every channel type, only when it has one", () => {
    const withReason = alert({ reason: "Controls every other role" });
    assert.match(JSON.stringify(discordAlert(withReason)), /"name":"Why","value":"Controls every other role"/);
    assert.match(JSON.stringify(slackAlert(withReason)), /\\nWhy: Controls every other role/);
    assert.equal(webhookPayload(withReason).reason, "Controls every other role");
    assert.doesNotMatch(JSON.stringify(discordAlert(alert())), /Why/);
    assert.doesNotMatch(JSON.stringify(slackAlert(alert())), /Why/);
    assert.equal("reason" in webhookPayload(alert()), false);
  });

  it("maps to the control plane's Alert shape plus log_index", () => {
    const h = toHistoryAlert(alert({ occurred_at: "2026-12-01T14:00:00+02:00" }));
    assert.deepEqual(Object.keys(h).sort(), [
      "at",
      "id",
      "log_index",
      "monitor",
      "network",
      "severity",
      "summary",
      "tx_hash",
    ]);
    assert.equal(h.at, "2026-12-01T12:00:00.000Z");
  });
});
