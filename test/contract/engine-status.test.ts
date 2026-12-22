// GET /v1/teams/{team}/status with the engine's relayed status: the engine block, monitor states merged
// with what the store knows, and team scoping. Every response is checked against api/openapi.yaml.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assertMatchesContract } from "../../src/contract/openapi.js";
import { parseEngineStatus } from "../../src/engine/status-file.js";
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

  it("reports unknown engine health before anything is relayed, and leaves monitors to the store", async () => {
    mock.seedMonitors("acme", [M("A")]);
    const { body } = await status();
    assert.equal(body.engine.state, "unknown");
    assert.equal(body.engine.stale_after_seconds, 180);
    assert.equal(body.engine.networks[0].state, "unknown");
    assert.equal(body.monitors[0].state, "active");
  });

  it("reports live engine health with the network's progress", async () => {
    mock.seedMonitors("acme", [M("A")]);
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
    assert.deepEqual(body.monitors[0], { name: "A", enabled: true, state: "active", last_alert_at: null, alerts_24h: 0 });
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
    await relay(
      failing(
        "monitor 'globex: Secret' has an invalid expression 'amount > 31337': bad; monitor 'acme: New' has an invalid expression 'value >': unexpected end of input",
      ),
    );
    const { body, text } = await status();
    const byName = Object.fromEntries(body.monitors.map((m: any) => [m.name, m]));
    assert.equal(byName.A.state, "active");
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
});
