// The engine dead-man sweep.
import assert from "node:assert/strict";
import {
  DEADMAN_ENTRIES,
  MemoryDeadmanStore,
  PENDING_LEASE_MS,
  checkEntries,
  createSweep,
  type DeadmanEntry,
} from "../../src/alerts/deadman.js";
import { RecordingOpsAlarm } from "../../src/alerts/retry.js";
import { silentLogger } from "../../src/log.js";

const MIN = 60_000;
const entry: DeadmanEntry = { id: "engine-eth", match: { source: "engine.ethereum-mainnet" }, everyMs: 5 * MIN };

function setup() {
  let now = Date.parse("2026-12-01T12:00:00Z");
  const clock = () => now;
  const store = new MemoryDeadmanStore(clock);
  const opsAlarm = new RecordingOpsAlarm();
  const sweep = createSweep({ entries: [entry], store, opsAlarm, logger: silentLogger, now: clock });
  return { store, opsAlarm, sweep, advance: (ms: number) => (now += ms), iso: () => new Date(now).toISOString() };
}

describe("dead-man sweep", () => {
  it("ships valid entries", () => {
    assert.doesNotThrow(() => checkEntries(DEADMAN_ENTRIES));
  });

  it("rejects duplicate ids, empty matches and short intervals", () => {
    assert.throws(() => checkEntries([entry, entry]), /used twice/);
    assert.throws(() => checkEntries([{ ...entry, match: {} }]), /matches everything/);
    assert.throws(() => checkEntries([{ ...entry, everyMs: MIN }]), /under 2m/);
  });

  it("stays quiet until armed by a first heartbeat", async () => {
    const t = setup();
    t.advance(60 * MIN);
    assert.deepEqual(await t.sweep(), { "engine-eth": "unchanged" });
    assert.equal(t.opsAlarm.raised.length, 0);
  });

  it("raises once when overdue, and resolves on the next heartbeat", async () => {
    const t = setup();
    await t.store.recordSeen("engine-eth", t.iso());
    t.advance(4 * MIN);
    assert.equal((await t.sweep())["engine-eth"], "unchanged");
    t.advance(2 * MIN);
    assert.equal((await t.sweep())["engine-eth"], "raised");
    assert.equal((await t.sweep())["engine-eth"], "unchanged", "raised once");
    assert.equal(t.opsAlarm.raised[0].id, "deadman:engine-eth");
    assert.equal(t.opsAlarm.raised[0].resolved, false);
    await t.store.recordSeen("engine-eth", t.iso());
    assert.equal((await t.sweep())["engine-eth"], "resolved");
    assert.equal(t.opsAlarm.raised[1].resolved, true);
    assert.equal(t.opsAlarm.raised.length, 2);
  });

  it("gives a failed raise back so the next sweep retries it", async () => {
    const t = setup();
    await t.store.recordSeen("engine-eth", t.iso());
    t.advance(6 * MIN);
    let fail = true;
    const raise = t.opsAlarm.raise.bind(t.opsAlarm);
    t.opsAlarm.raise = async (a) => {
      if (fail) {
        fail = false;
        throw new Error("down");
      }
      return raise(a);
    };
    await assert.rejects(t.sweep(), /dead-man sweep failed for engine-eth/);
    assert.equal((await t.sweep())["engine-eth"], "raised");
  });

  it("takes over a raise whose sweep died mid-send after the lease", async () => {
    const t = setup();
    await t.store.recordSeen("engine-eth", t.iso());
    t.advance(6 * MIN);
    const rec = await t.store.get("engine-eth");
    assert.ok(await t.store.claimRaise("engine-eth", rec.lastSeen!, t.iso())); // a sweep that then died
    assert.equal((await t.sweep())["engine-eth"], "unchanged", "lease still held");
    t.advance(PENDING_LEASE_MS + 1000);
    assert.equal((await t.sweep())["engine-eth"], "raised");
  });

  it("never moves lastSeen back, and clamps a future heartbeat to now", async () => {
    const t = setup();
    await t.store.recordSeen("engine-eth", "2026-12-01T12:00:00Z");
    await t.store.recordSeen("engine-eth", "2026-12-01T11:00:00Z");
    assert.equal((await t.store.get("engine-eth")).lastSeen, "2026-12-01T12:00:00.000Z");
    await t.store.recordSeen("engine-eth", "2027-01-01T00:00:00Z");
    assert.equal((await t.store.get("engine-eth")).lastSeen, t.iso());
  });
});
