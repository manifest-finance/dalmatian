// GET /v1/teams/{team}/status with the engine's relayed status: the engine block, monitor states merged
// with what the store knows, and team scoping. Every response is checked against api/openapi.yaml.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SQSEvent } from "aws-lambda";
import { userPrincipal } from "../../src/auth/verifier.js";
import { createCompilerHandler, toTeamRules } from "../../src/compiler/lambda.js";
import { assertMatchesContract } from "../../src/contract/openapi.js";
import { parseEngineStatus } from "../../src/engine/status-file.js";
import { silentLogger } from "../../src/log.js";
import { MemoryEngineStatusStore, MemoryRejectionStore } from "../../src/store/memory.js";
import { startTestServer, type TestServer } from "../support/server.js";

const NET = "ethereum_mainnet";
const WRITTEN = Date.parse("2026-12-03T18:42:53Z");
const FIXTURE = readFileSync("test/fixtures/engine-status.json", "utf8");
const M = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  network: NET,
  address: "0x0000000000000000000000000000000000000001",
  events: ["event Upgraded(address indexed implementation)"],
  expression: null,
  severity: "HIGH",
  channels: ["security"],
  enabled: true,
  ...extra,
});

describe("status with engine health", () => {
  let clock = WRITTEN + 30_000;
  let mock: TestServer;
  beforeEach(async () => {
    clock = WRITTEN + 30_000;
    mock = await startTestServer({ now: () => clock });
  });
  afterEach(async () => {
    await mock.close();
  });

  const relay = async (patch: (f: any) => void = () => {}) => {
    const f = JSON.parse(FIXTURE);
    patch(f);
    await mock.stores.engineStatus.put({ network: NET, relayedAt: clock, status: parseEngineStatus(JSON.stringify(f)) });
  };
  const status = async (team = "acme") => {
    const res = await fetch(`${mock.url}/v1/teams/${team}/status`, { headers: { authorization: "Bearer test-token" } });
    const text = await res.text();
    const body = JSON.parse(text);
    assertMatchesContract("GET", "/v1/teams/{team}/status", res.status, body);
    return { status: res.status, body, text };
  };
  const failing = (error: string) => (f: any) =>
    (f.rules.failing = {
      version: "v8",
      error,
      attempts: 3,
      first_failed_at: "2026-12-03T18:40:00Z",
      last_failed_at: "2026-12-03T18:42:00Z",
      next_retry_at: "2026-12-03T18:43:00Z",
    });

  const COMPILED_AT = "2026-12-03T18:42:00.000Z";
  // The compiler's record for the team's current revision: clean unless errors are given.
  const compiled = (version: string, errors: { monitor: string | null; reason: string }[] = []) =>
    mock.stores.compileStatus.replace(
      NET,
      new Map([["acme", { version, revision: mock.team("acme").revision, errors, compiledAt: COMPILED_AT }]]),
    );

  it("reports unknown engine health before anything is relayed, and leaves monitors to the store", async () => {
    mock.seedMonitors("acme", [M("A")]);
    await compiled("v7");
    const { body } = await status();
    assert.equal(body.engine.state, "unknown");
    assert.equal(body.engine.stale_after_seconds, 180);
    assert.equal(body.engine.networks[0].state, "unknown");
    assert.equal(body.monitors[0].state, "active");
    assert.equal(body.monitors[0].compiled_at, COMPILED_AT);
  });

  it("reports a monitor pending until the compiler records its revision, then active with compiled_at", async () => {
    mock.seedMonitors("acme", [M("A"), M("B", { enabled: false })]);
    let { body } = await status();
    assert.deepEqual(
      body.monitors.map((m: any) => [m.name, m.state, m.reason, m.compiled_at]),
      [
        ["A", "pending", "revision 1 is not compiled yet", null],
        ["B", "paused", undefined, null],
      ],
    );
    await compiled("v7");
    ({ body } = await status());
    assert.deepEqual(
      body.monitors.map((m: any) => [m.name, m.state, m.reason, m.compiled_at]),
      [
        ["A", "active", undefined, COMPILED_AT],
        ["B", "paused", undefined, COMPILED_AT],
      ],
    );
    // A newer revision is pending again: the record is for the revision before it.
    mock.seedMonitors("acme", [M("A")]);
    ({ body } = await status());
    assert.deepEqual(
      [body.monitors[0].state, body.monitors[0].reason, body.monitors[0].compiled_at],
      ["pending", "revision 2 is not compiled yet", null],
    );
  });

  it("reports a compiled monitor pending while fresh engine status runs an older version, active once loaded", async () => {
    mock.seedMonitors("acme", [M("A")]);
    await compiled("v8");
    await relay();
    let { body } = await status();
    assert.deepEqual(
      [body.monitors[0].state, body.monitors[0].reason, body.monitors[0].compiled_at],
      ["pending", "compiled, waiting for the engine to load it", COMPILED_AT],
    );
    await relay((f) => (f.rules.active.version = "boot"));
    ({ body } = await status());
    assert.equal(body.monitors[0].state, "pending");
    await relay((f) => (f.rules.active.version = "v8"));
    ({ body } = await status());
    assert.deepEqual(
      [body.monitors[0].state, body.monitors[0].reason, body.monitors[0].compiled_at],
      ["active", undefined, COMPILED_AT],
    );
  });

  it("falls back to the compile record when the engine status is stale", async () => {
    mock.seedMonitors("acme", [M("A")]);
    await compiled("v8");
    await relay();
    clock = WRITTEN + 181_000;
    const { body } = await status();
    assert.equal(body.engine.state, "stale");
    assert.equal(body.monitors[0].state, "active");
  });

  it("reports a monitor the compiler left out as not running, not pending", async () => {
    mock.seedMonitors("acme", [M("A")]);
    await compiled("v8", [{ monitor: "A", reason: "compiler says no" }]);
    await relay();
    const { body } = await status();
    assert.deepEqual(
      [body.monitors[0].state, body.monitors[0].reason, body.monitors[0].compiled_at],
      ["not_running", "compiler says no", COMPILED_AT],
    );
  });

  it("reports live engine health with the network's progress", async () => {
    mock.seedMonitors("acme", [M("A")]);
    await compiled("v7");
    await relay();
    const { body } = await status();
    assert.deepEqual(body.engine, {
      state: "live",
      stale_after_seconds: 180,
      networks: [
        {
          name: NET,
          state: "watching",
          last_block: 21345678,
          last_block_at: "2026-12-03T18:42:47.112Z",
          written_at: "2026-12-03T18:42:53Z",
          rules_version: "v7",
        },
      ],
    });
    assert.deepEqual(body.monitors[0], {
      name: "A",
      enabled: true,
      state: "active",
      compiled_at: COMPILED_AT,
      last_alert_at: null,
      alerts_24h: 0,
    });
  });

  it("shows a monitor the engine reports not running, in the API's words: no engine diagnostic on either surface", async () => {
    mock.seedMonitors("acme", [M("A")]);
    const SENTINEL = "SENTINEL-c0ffee upstream: token=abc123";
    await relay((f) => {
      f.networks[NET] = { state: "not_running", reason: SENTINEL, last_block: 1, last_block_at: "2026-12-03T18:40:00Z" };
      Object.assign(f.monitors[0], { state: "not_running", reason: `network ethereum_mainnet: ${SENTINEL}` });
    });
    const { body, text } = await status();
    assert.equal(body.engine.networks[0].state, "not_running");
    assert.equal(
      body.engine.networks[0].reason,
      "the engine reports this network not running: no block processed since block 1 at 2026-12-03T18:40:00Z",
    );
    assert.equal(body.monitors[0].state, "not_running");
    assert.equal(body.monitors[0].reason, "the engine reports this monitor not running: network ethereum_mainnet is not running");
    assert.doesNotMatch(text, /SENTINEL|upstream|abc123/);
  });

  it("reports a monitor missing while a version fails, without the engine's error text", async () => {
    mock.seedMonitors("acme", [M("A"), M("New")]);
    await compiled("v8");
    await relay(
      failing(
        "monitor 'globex: Secret' has an invalid expression 'amount > 31337': bad; monitor 'acme: New' has an invalid expression 'value >': unexpected end of input",
      ),
    );
    const { body, text } = await status();
    const byName = Object.fromEntries(body.monitors.map((m: any) => [m.name, m]));
    // A is in the rules the engine runs, but its revision compiled into v8, which has not loaded.
    assert.deepEqual([byName.A.state, byName.A.reason], ["pending", "compiled, waiting for the engine to load it"]);
    assert.equal(byName.New.state, "not_running");
    assert.equal(
      byName.New.reason,
      "the engine is not running this monitor: the rules version it runs (v7) do not include it, and the newest published rules version has failed to load since 2026-12-03T18:40:00Z",
    );
    assert.doesNotMatch(text, /globex|31337|Secret|value >/);
  });

  it("never presents a forged per-monitor fragment from a load error as a team's diagnostic", async () => {
    mock.seedMonitors("acme", [M("New")]);
    const forged = "monitors: could not load; monitor 'acme: New' has FORGED-by-globex text";
    await relay(failing(forged));
    const { body, text } = await status();
    assert.equal(body.monitors[0].state, "not_running");
    assert.doesNotMatch(text, /FORGED|globex|could not load/);
  });

  it("does not blame an older failure for a monitor added after it", async () => {
    // v8 failed at 18:40 for another monitor; the team adds "Added" afterwards, before the compiler publishes it.
    mock.seedMonitors("acme", [M("A"), M("Added")]);
    await relay(failing("monitor 'acme: Gone' has an invalid expression 'x': bad"));
    const { body, text } = await status();
    const added = body.monitors.find((m: any) => m.name === "Added");
    assert.doesNotMatch(added.reason, /because|rejected|v8/);
    assert.doesNotMatch(text, /Gone/);
  });

  it("never shows a team another team's monitors", async () => {
    mock.seedMonitors("acme", [M("A")]);
    await relay((f) => Object.assign(f.monitors[1], { state: "not_running", reason: "network ethereum_mainnet: globex detail" }));
    const { body, text } = await status();
    assert.deepEqual(
      body.monitors.map((m: any) => m.name),
      ["A"],
    );
    assert.doesNotMatch(text, /globex|Secret/);
  });

  it("stops trusting a stale status: health reads stale and monitor states fall back to the store", async () => {
    mock.seedMonitors("acme", [M("A")]);
    await compiled("v7");
    await relay((f) => Object.assign(f.monitors[0], { state: "not_running", reason: "network ethereum_mainnet: x" }));
    clock = WRITTEN + 181_000;
    const { body } = await status();
    assert.equal(body.engine.state, "stale");
    assert.equal(body.engine.networks[0].state, "unknown");
    assert.match(body.engine.networks[0].reason, /the engine or its status relay has stopped/);
    assert.equal(body.monitors[0].state, "active");
  });

  it("keeps the compiler's verdict first, and never reports a paused monitor as not running", async () => {
    mock.seedMonitors("acme", [M("A"), M("B", { enabled: false })]);
    await mock.stores.compileStatus.replace(
      NET,
      new Map([["acme", { version: "v7", revision: mock.team("acme").revision, errors: [{ monitor: "A", reason: "compiler says no" }] }]]),
    );
    await relay((f) => {
      Object.assign(f.monitors[0], { state: "not_running", reason: "network ethereum_mainnet: engine says no" });
      failing("monitor 'acme: B' has an invalid expression 'x': bad")(f);
    });
    const { body } = await status();
    assert.deepEqual(
      body.monitors.map((m: any) => [m.name, m.state, m.reason]),
      [
        ["A", "not_running", "compiler says no"],
        ["B", "paused", undefined],
      ],
    );
  });

  it("keeps a team active when another team applies; only the team that applied waits for the engine", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "lookout-status-pending-")), NET);
    try {
      await mock.stores.teams.addMember("globex", userPrincipal("user_1"));
      const compiler = createCompilerHandler({
        source: {
          teamRules: async () =>
            [...mock.stores.teams.teams.values()].map((t) =>
              toTeamRules({ slug: t.slug, revision: t.revision, monitors: JSON.stringify(t.monitors) }),
            ),
        },
        snapshotDir: dir,
        engineStatus: new MemoryEngineStatusStore(),
        rejections: new MemoryRejectionStore(),
        network: NET,
        statuses: mock.stores.compileStatus,
        logger: silentLogger,
        now: () => clock,
      });
      const apply = (team: string) =>
        compiler({
          Records: [
            {
              messageId: `m-${team}-${mock.team(team).revision}`,
              body: JSON.stringify({ schema: "lookout.apply.v1", team, revision: mock.team(team).revision, network: NET }),
            },
          ],
        } as unknown as SQSEvent);
      const view = async (team: string) =>
        (await status(team)).body.monitors.map((m: any) => [m.name, m.state, m.reason, m.compiled_at]);

      // Both teams compiled into v1, and the engine runs it.
      mock.seedMonitors("acme", [M("A")]);
      mock.seedMonitors("globex", [M("G")]);
      await apply("acme");
      const first = new Date(clock).toISOString();
      await relay((f) => (f.rules.active.version = "v1"));
      assert.deepEqual(await view("acme"), [["A", "active", undefined, first]]);

      // globex applies and publishes v2 while the engine still runs v1.
      clock += 10_000;
      mock.seedMonitors("globex", [M("G"), M("G2")]);
      await apply("globex");
      const second = new Date(clock).toISOString();
      await relay((f) => (f.rules.active.version = "v1"));
      assert.deepEqual(await view("acme"), [["A", "active", undefined, first]], "acme did not change");
      assert.deepEqual(await view("globex"), [
        ["G", "pending", "compiled, waiting for the engine to load it", second],
        ["G2", "pending", "compiled, waiting for the engine to load it", second],
      ]);

      // The engine loads v2: both active, acme still with its own compile time.
      await relay((f) => (f.rules.active.version = "v2"));
      assert.deepEqual(await view("acme"), [["A", "active", undefined, first]]);
      assert.deepEqual(
        (await view("globex")).map((m: unknown[]) => m[1]),
        ["active", "active"],
      );
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });
});
