// The engine status file (src/engine/status-file.ts), the relay that copies it (src/engine/relay.ts) and the
// health status derives from it (src/engine/health.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { engineBehind, engineHealth, engineMonitorProblem } from "../../src/engine/health.js";
import { createRelayHandler, MAX_STATUS_FILE_BYTES, relayConfig } from "../../src/engine/relay.js";
import { parseEngineStatus, type EngineStatusFile } from "../../src/engine/status-file.js";
import { silentLogger } from "../../src/log.js";
import { MemoryEngineStatusStore } from "../../src/store/memory.js";
import type { EngineStatusRecord } from "../../src/store/types.js";

const FIXTURE = readFileSync("test/fixtures/engine-status.json", "utf8");
const NET = "ethereum_mainnet";
const WRITTEN = Date.parse("2026-12-03T18:42:53Z");
const file = (patch: (f: any) => void = () => {}): EngineStatusFile => {
  const f = JSON.parse(FIXTURE);
  patch(f);
  return parseEngineStatus(JSON.stringify(f));
};
const record = (status: EngineStatusFile): EngineStatusRecord => ({ network: NET, relayedAt: WRITTEN, status });

describe("engineBehind", () => {
  const running = (version: string) => {
    const s = file();
    return new Map([[NET, { ...s, rules: { ...s.rules, active: { ...s.rules.active, version } } }]]);
  };

  it("is true only when the engine runs an older version, or boot", () => {
    assert.equal(engineBehind(NET, "v8", running("v7")), true);
    assert.equal(engineBehind(NET, "v1", running("boot")), true);
    assert.equal(engineBehind(NET, "v7", running("v7")), false);
    assert.equal(engineBehind(NET, "v6", running("v7")), false);
    assert.equal(engineBehind("other_network", "v8", running("v7")), false, "no fresh status for the network");
  });

  it("claims nothing when either version cannot be read", () => {
    for (const version of ["latest", "v0", "v01", ""]) {
      assert.equal(engineBehind(NET, version, running("v7")), false, `compiled version ${JSON.stringify(version)}`);
      assert.equal(engineBehind(NET, "v8", running(version)), false, `engine version ${JSON.stringify(version)}`);
    }
  });
});

describe("engine status file", () => {
  it("parses the schema 1 file the engine writes", () => {
    const s = parseEngineStatus(FIXTURE);
    assert.equal(s.written_at, "2026-12-03T18:42:53Z");
    assert.equal(s.rules.active.version, "v7");
    assert.equal(s.rules.failing, null);
    assert.deepEqual(s.networks[NET], {
      state: "watching",
      last_block: 21345678,
      last_block_at: "2026-12-03T18:42:47.112Z",
    });
    assert.deepEqual(s.monitors[0], { name: "acme: A", networks: [NET], state: "active", last_match_at: null });
  });

  it("keeps the schema's fields and drops anything an engine adds", () => {
    const s = file((f) => {
      f.extra = "x";
      f.monitors[0].future = 1;
    });
    assert.equal("extra" in s, false);
    assert.equal("future" in s.monitors[0], false);
  });

  it("refuses another schema, a bare not_running, and a bad timestamp", () => {
    const bad = (patch: (f: any) => void) => () => file(patch);
    assert.throws(
      bad((f) => (f.schema = 2)),
      /schema is not 1, the only schema this reader knows/,
    );
    assert.throws(
      bad((f) => (f.monitors[0].state = "not_running")),
      /monitors\[0\]\.reason is not a string/,
    );
    assert.throws(
      bad((f) => (f.written_at = "yesterday")),
      /written_at is not an RFC 3339 timestamp/,
    );
    // Date.parse accepts these; a value shown to teams must be the engine's RFC 3339 form.
    assert.throws(
      bad((f) => (f.written_at = "Tue, 03 Dec 2026 18:42:53 GMT")),
      /written_at is not an RFC 3339 timestamp/,
    );
    assert.throws(
      bad((f) => (f.networks[NET].state = "paused")),
      /state is unknown/,
    );
    assert.throws(() => parseEngineStatus("{"), /not JSON/);
  });

  it("never copies file content into its errors, which reach the relay's log", () => {
    const SENTINEL = "SENTINEL-c0ffee";
    const message = (text: string) => {
      try {
        parseEngineStatus(text);
      } catch (e) {
        return (e as Error).message;
      }
      assert.fail("expected a refusal");
    };
    // JSON.parse's own message quotes the input around the error.
    assert.doesNotMatch(message(`{"schema": 1, "written_at": "${SENTINEL}" ,,}`), /SENTINEL/);
    assert.doesNotMatch(message(`{"schema": "${SENTINEL}"}`), /SENTINEL/);
    const f = JSON.parse(FIXTURE);
    f.networks[SENTINEL] = { state: "nope" };
    assert.doesNotMatch(message(JSON.stringify(f)), /SENTINEL/);
    const g = JSON.parse(FIXTURE);
    g.monitors[0].last_match_at = SENTINEL;
    assert.doesNotMatch(message(JSON.stringify(g)), /SENTINEL/);
  });

  it("reads a failing version and a network's reason", () => {
    const s = file((f) => {
      f.rules.failing = {
        version: "v8",
        error: "monitor 'acme: A' has an invalid expression 'x': nope",
        attempts: 2,
        first_failed_at: "2026-12-03T18:40:00Z",
        last_failed_at: "2026-12-03T18:41:00Z",
        next_retry_at: "2026-12-03T18:42:00Z",
      };
      f.networks[NET] = {
        state: "not_running",
        reason: "no block processed since x",
        last_block: null,
        last_block_at: null,
      };
    });
    assert.equal(s.rules.failing?.version, "v8");
    assert.equal(s.networks[NET].reason, "no block processed since x");
  });
});

describe("engine status relay", () => {
  const relay = (read: () => Promise<Buffer | null>, store = new MemoryEngineStatusStore()) => ({
    store,
    run: createRelayHandler({
      file: "/mnt/status/ethereum_mainnet.json",
      network: NET,
      store,
      logger: silentLogger,
      now: () => 42,
      read,
    }),
  });

  it("copies the file as the engine wrote it, written_at included", async () => {
    const r = relay(async () => Buffer.from(FIXTURE));
    assert.deepEqual(await r.run(), { relayed: true, written_at: "2026-12-03T18:42:53Z" });
    assert.deepEqual(await r.store.get(NET), { network: NET, relayedAt: 42, status: parseEngineStatus(FIXTURE) });
  });

  it("writes nothing while the engine has not written a file", async () => {
    const r = relay(async () => null);
    assert.deepEqual(await r.run(), { relayed: false, reason: "missing" });
    assert.equal(await r.store.get(NET), null);
  });

  it("throws on a file it cannot copy, leaving the last good record to go stale", async () => {
    const store = new MemoryEngineStatusStore();
    await relay(async () => Buffer.from(FIXTURE), store).run();
    await assert.rejects(relay(async () => Buffer.from('{"schema":2}'), store).run(), /schema is not 1/);
    await assert.rejects(
      relay(async () => Buffer.alloc(MAX_STATUS_FILE_BYTES + 1, " "), store).run(),
      /the relay copies at most/,
    );
    assert.equal((await store.get(NET))?.status.written_at, "2026-12-03T18:42:53Z");
  });

  it("reads a real file and treats a missing one as not written yet", async () => {
    const store = new MemoryEngineStatusStore();
    const real = createRelayHandler({
      file: "test/fixtures/engine-status.json",
      network: NET,
      store,
      logger: silentLogger,
    });
    assert.equal((await real()).relayed, true);
    const none = createRelayHandler({
      file: "test/fixtures/no-such-status.json",
      network: NET,
      store,
      logger: silentLogger,
    });
    assert.deepEqual(await none(), { relayed: false, reason: "missing" });
  });

  it("requires its three settings", () => {
    assert.throws(() => relayConfig({ LOOKOUT_TEAMS_TABLE: "t" }), /LOOKOUT_STATUS_FILE, LOOKOUT_NETWORK/);
  });
});

describe("engine health", () => {
  it("is live while the status is younger than the threshold", () => {
    const h = engineHealth(new Map([[NET, record(file())]]), WRITTEN + 179_000, 180);
    assert.equal(h.view.state, "live");
    assert.deepEqual(h.view.networks, [
      {
        name: NET,
        state: "watching",
        last_block: 21345678,
        last_block_at: "2026-12-03T18:42:47.112Z",
        written_at: "2026-12-03T18:42:53Z",
        rules_version: "v7",
      },
    ]);
    assert.equal(h.live.size, 1);
  });

  it("calls an old status stale and trusts nothing in it", () => {
    const h = engineHealth(new Map([[NET, record(file())]]), WRITTEN + 181_000, 180);
    assert.equal(h.view.state, "stale");
    assert.equal(h.view.networks[0].state, "unknown");
    assert.match(h.view.networks[0].reason!, /more than 180 s ago: the engine or its status relay has stopped/);
    assert.equal(h.live.size, 0);
  });

  it("is unknown when nothing has been relayed", () => {
    const h = engineHealth(new Map([[NET, null]]), WRITTEN, 180);
    assert.equal(h.view.state, "unknown");
    assert.deepEqual(h.view.networks[0], {
      name: NET,
      state: "unknown",
      reason: "the engine has not reported its status",
      last_block: null,
      last_block_at: null,
      written_at: null,
      rules_version: null,
    });
  });

  it("reports a network the engine does not watch, and a stalled one in the API's words, never the engine's", () => {
    const unwatched = engineHealth(new Map([[NET, record(file((f) => (f.networks = {})))]]), WRITTEN, 180);
    assert.equal(unwatched.view.networks[0].state, "not_running");
    assert.equal(unwatched.view.networks[0].reason, "the engine does not watch this network");
    const stalled = engineHealth(
      new Map([
        [
          NET,
          record(
            file((f) =>
              Object.assign(f.networks[NET], {
                state: "not_running",
                reason: "watcher failed: SENTINEL-c0ffee upstream",
              }),
            ),
          ),
        ],
      ]),
      WRITTEN,
      180,
    );
    assert.equal(stalled.view.networks[0].state, "not_running");
    assert.equal(
      stalled.view.networks[0].reason,
      "the engine reports this network not running: no block processed since block 21345678 at 2026-12-03T18:42:47.112Z",
    );
    const never = engineHealth(
      new Map([
        [
          NET,
          record(
            file((f) =>
              Object.assign(f.networks[NET], {
                state: "not_running",
                reason: "SENTINEL-c0ffee",
                last_block: null,
                last_block_at: null,
              }),
            ),
          ),
        ],
      ]),
      WRITTEN,
      180,
    );
    assert.equal(
      never.view.networks[0].reason,
      "the engine reports this network not running: no block processed since the engine started at 2026-12-03T18:00:01Z",
    );
  });

  it("shows only a rules version named as the compiler names them", () => {
    const odd = engineHealth(
      new Map([[NET, record(file((f) => (f.rules.active.version = "v7 SENTINEL text")))]]),
      WRITTEN,
      180,
    );
    assert.equal(odd.view.networks[0].rules_version, null);
    const rv = (v: string) =>
      engineHealth(new Map([[NET, record(file((f) => (f.rules.active.version = v)))]]), WRITTEN, 180).view.networks[0]
        .rules_version;
    assert.deepEqual(["v1", "v42", "boot", "v0", "token_like-Label.1", "V7", "boot2"].map(rv), [
      "v1",
      "v42",
      "boot",
      null,
      null,
      null,
      null,
    ]);
  });
});

describe("engine monitor problems", () => {
  const live = (s: EngineStatusFile) => new Map([[NET, s]]);
  const failing = (error: string) => (f: any) =>
    (f.rules.failing = {
      version: "v8",
      error,
      attempts: 1,
      first_failed_at: "2026-12-03T18:40:00Z",
      last_failed_at: "2026-12-03T18:40:00Z",
      next_retry_at: "2026-12-03T18:41:00Z",
    });

  it("says nothing about a monitor the engine runs, and words a not_running one itself", () => {
    assert.equal(engineMonitorProblem("acme", { name: "A", network: NET }, live(file())), null);
    const down = file((f) => {
      Object.assign(f.networks[NET], { state: "not_running", reason: "SENTINEL-c0ffee" });
      Object.assign(f.monitors[0], { state: "not_running", reason: "network ethereum_mainnet: SENTINEL-c0ffee" });
    });
    assert.equal(
      engineMonitorProblem("acme", { name: "A", network: NET }, live(down)),
      "the engine reports this monitor not running: network ethereum_mainnet is not running",
    );
    const unwatched = file((f) => {
      f.networks = {};
      Object.assign(f.monitors[0], {
        state: "not_running",
        reason: "network ethereum_mainnet is not watched: SENTINEL",
      });
    });
    assert.equal(
      engineMonitorProblem("acme", { name: "A", network: NET }, live(unwatched)),
      "the engine reports this monitor not running: it does not watch network ethereum_mainnet",
    );
  });

  it("matches the engine name as the engine does, ignoring case and surrounding space", () => {
    assert.equal(engineMonitorProblem("acme", { name: " a ", network: NET }, live(file())), null);
  });

  it("says nothing without fresh status, or while no version is failing (a reload still in flight)", () => {
    assert.equal(engineMonitorProblem("acme", { name: "A", network: NET }, new Map()), null);
    assert.equal(engineMonitorProblem("acme", { name: "New", network: NET }, live(file())), null);
  });

  it("reports a missing monitor and a failing version as two facts, without the engine's error text", () => {
    const s = file(failing("monitor 'acme: New' has an invalid expression 'value >': SENTINEL-c0ffee"));
    assert.equal(
      engineMonitorProblem("acme", { name: "New", network: NET }, live(s)),
      "the engine is not running this monitor: the rules version it runs (v7) do not include it, and the newest published rules version has failed to load since 2026-12-03T18:40:00Z",
    );
  });

  it("shows nothing of a forged delimiter: one team's text never reaches another", () => {
    // A load error whose text a tenant controls, carrying a fragment shaped like the engine's per-monitor errors.
    const s = file(failing("monitors: bad expression 'x'; monitor 'acme: New' has SENTINEL-c0ffee planted by globex"));
    const problem = engineMonitorProblem("acme", { name: "New", network: NET }, live(s))!;
    assert.doesNotMatch(problem, /SENTINEL|globex|planted|monitors:/);
  });

  it("does not claim an older failure caused the absence of a monitor added after it", () => {
    // v8 failed at 18:40; the team applied "Added" afterwards and the compiler has not published it yet.
    const s = file(failing("monitor 'acme: Other' has an invalid expression 'x': bad"));
    const problem = engineMonitorProblem("acme", { name: "Added", network: NET }, live(s))!;
    assert.doesNotMatch(problem, /because|rejected|v8|Other/);
    assert.match(problem, /do not include it, and the newest published rules version has failed to load since/);
  });
});
