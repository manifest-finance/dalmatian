import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { FIXTURES, fixture, SPIKE_TEAM_ID, withAnyStatus } from "./helpers.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SPIKE_YAML = fileURLToPath(new URL("lookout.yaml", FIXTURES));

function cli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--import", "tsx", join(ROOT, "scripts/compile-rules.ts"), ...args],
      { cwd: ROOT },
      (error, stdout, stderr) => resolve({ code: error ? ((error.code as number) ?? 1) : 0, stdout, stderr }),
    );
  });
}

describe("compile-rules CLI", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lookout-compile-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("publishes the spike monitor as v1, then v2, switching CURRENT", async () => {
    const out = join(dir, "rules");
    const args = ["--chain", "ethereum_mainnet", "--out", out, "--team-id", `acme=${SPIKE_TEAM_ID}`, SPIKE_YAML];

    const first = await cli(args);
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /published v1 \(1 monitor\(s\)\)/);
    assert.equal(readFileSync(join(out, "CURRENT"), "utf8"), "v1\n");
    assert.equal(
      readFileSync(join(out, "v1/monitors/acme_usdc_large_transfer.json"), "utf8"),
      withAnyStatus(fixture("monitor.acme_usdc_large_transfer.json")),
    );
    assert.ok(existsSync(join(out, "v1/triggers/scripts/lookout_notify.py")));

    const second = await cli(args);
    assert.equal(second.code, 0, second.stderr);
    assert.equal(readFileSync(join(out, "CURRENT"), "utf8"), "v2\n");
    const trigger = JSON.parse(readFileSync(join(out, "v2/triggers/acme_usdc_large_transfer_notify.json"), "utf8"));
    assert.equal(
      trigger.acme_usdc_large_transfer_notify.config.script_path,
      "./rules/v2/triggers/scripts/lookout_notify.py",
    );
    assert.deepEqual(readdirSync(out).sort(), ["CURRENT", "v1", "v2"]);
  });

  it("writes nothing and exits 1 with per-monitor errors when a monitor is invalid", async () => {
    const yaml = join(dir, "bad.yaml");
    writeFileSync(
      yaml,
      [
        "team: acme",
        "monitors:",
        "  - name: Paused",
        "    network: ethereum_mainnet",
        '    address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"',
        "    events: [event Paused(address)]",
        "    severity: HIGH",
        "",
      ].join("\n"),
    );
    const out = join(dir, "rules");
    const run = await cli(["--chain", "ethereum_mainnet", "--out", out, yaml]);
    assert.equal(run.code, 1);
    const errors = JSON.parse(run.stderr.slice(run.stderr.indexOf("["), run.stderr.lastIndexOf("]") + 1));
    assert.deepEqual(
      errors.map((e: { team: string; monitor: string; code: string }) => [e.team, e.monitor, e.code]),
      [["acme", "Paused", "invalid_event"]],
    );
    assert.ok(!existsSync(out));
  });

  it("checks without writing", async () => {
    const run = await cli(["--chain", "ethereum_mainnet", "--check", SPIKE_YAML]);
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /ok: 1 monitor\(s\) compile for ethereum_mainnet as v1/);
  });

  const monitorYaml = (fields: string[]) =>
    [
      "team: acme",
      "monitors:",
      "  - name: Paused",
      "    network: ethereum_mainnet",
      '    address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"',
      "    events: [event Paused(address account)]",
      "    severity: HIGH",
      ...fields.map((f) => `    ${f}`),
      "",
    ].join("\n");

  for (const [field, message] of [
    ["expression: 5", /expression must be a string or null/],
    ["expression: [a, b]", /expression must be a string or null/],
    ["check: frequency", /check must be an object/],
    ["check: { type: nope }", /check\.type must be one of frequency, rate_limit/],
    ["check: { type: frequency }", /invalid or missing check parameter window_seconds, threshold/],
    [
      "check: { type: frequency, window_seconds: 0, threshold: 3 }",
      /invalid or missing check parameter window_seconds/,
    ],
    ["check: { type: frequency, window_seconds: 60, threshold: 1.5 }", /invalid or missing check parameter threshold/],
    [
      'check: { type: frequency, window_seconds: "60", threshold: 3 }',
      /invalid or missing check parameter window_seconds/,
    ],
    ["check: { type: frequency, window_seconds: 60, threshold: 3, extra: 1 }", /unknown check key extra/],
    ["check: { type: rate_limit, direction: up, limit: '5', decimals: 6, window_seconds: 60 }", /parameter direction/],
    ["enabled: yes please", /enabled must be true or false/],
    ["channel: ops", /monitors\[0\]\.channel is not a monitor field/],
    ["transaction: { expresion: value > 0 }", /monitors\[0\]\.transaction\.expresion is not a transaction field/],
  ] as const) {
    it(`rejects malformed input before casting: ${field}`, async () => {
      const yaml = join(dir, "shape.yaml");
      writeFileSync(yaml, monitorYaml([field]));
      const run = await cli(["--chain", "ethereum_mainnet", "--out", join(dir, "rules"), yaml]);
      assert.equal(run.code, 2, run.stdout);
      assert.match(run.stderr, message);
      assert.ok(!existsSync(join(dir, "rules")));
    });
  }

  it("admits a well-formed check past shape validation and compiles it", async () => {
    const yaml = join(dir, "check.yaml");
    const feeds = '["0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6", "0x3E7d1eAB13ad0104d2750B8863b489D65364e32D"]';
    writeFileSync(
      yaml,
      monitorYaml([
        `check: { type: depeg, pool: "0x3416cf6c708da44db2624d63ea0aaef7113527c6", token0_decimals: 6, token1_decimals: 6, warn_band: [0.995, 1.005], critical_band: [0.98, 1.02], feeds: ${feeds} }`,
      ]),
    );
    const run = await cli(["--chain", "ethereum_mainnet", "--check", yaml]);
    assert.equal(run.code, 0, run.stderr);
  });

  it("--partial publishes the monitors that compiled and still exits 1", async () => {
    const yaml2 = join(dir, "globex.yaml");
    writeFileSync(yaml2, monitorYaml(["expression: account >== 5"]).replace("team: acme", "team: globex"));
    const out2 = join(dir, "rules2");
    const run2 = await cli(["--chain", "ethereum_mainnet", "--out", out2, "--partial", SPIKE_YAML, yaml2]);
    assert.equal(run2.code, 1);
    assert.match(run2.stdout, /published v1 \(1 monitor\(s\)\)/);
    assert.match(run2.stderr, /"code": "invalid_expression"/);
    assert.deepEqual(readdirSync(join(out2, "v1/monitors")), ["acme_usdc_large_transfer.json"]);
  });

  it("keeps a function declaration already live in the reload directory over a conflicting newcomer, with --partial", async () => {
    const team = (slug: string, name: string, fn: string) => {
      const file = join(dir, `${slug}.yaml`);
      writeFileSync(
        file,
        [
          `team: ${slug}`,
          "monitors:",
          `  - name: ${name}`,
          "    network: ethereum_mainnet",
          '    address: "0x1111111111111111111111111111111111111111"',
          `    functions: ["${fn}"]`,
          "    severity: HIGH",
          "",
        ].join("\n"),
      );
      return file;
    };
    const out = join(dir, "rules");
    const acme = team("acme", "Sweeps", "function sweep(address token, address to)");
    const first = await cli(["--chain", "ethereum_mainnet", "--out", out, acme]);
    assert.equal(first.code, 0, first.stderr);

    const globex = team("globex", "Sweeps", "function sweep(address a, address b)");
    const run = await cli(["--chain", "ethereum_mainnet", "--out", out, "--partial", acme, globex]);
    assert.equal(run.code, 1);
    const errors = JSON.parse(run.stderr.slice(run.stderr.indexOf("["), run.stderr.lastIndexOf("]") + 1));
    assert.deepEqual(
      errors.map((e: { team: string; monitor: string }) => [e.team, e.monitor]),
      [["globex", "Sweeps"]],
    );
    assert.deepEqual(readdirSync(join(out, "v2/monitors")), ["acme_sweeps.json"]);
  });

  it("--wait reports an engine rejection back, attributed to the monitor, and exits 1", async () => {
    const out = join(dir, "rules");
    mkdirSync(join(out, "status"), { recursive: true });
    writeFileSync(
      join(out, "status/v1.json"),
      JSON.stringify({
        version: "v1",
        state: "rejected",
        evaluated_at: "2026-12-02T08:00:00Z",
        active_version: "boot",
        errors: [
          { monitor: "acme: USDC large transfer", message: "uses network 'x'" },
          { monitor: null, message: "monitor 'acme: USDC large transfer' is quoted but not named" },
        ],
      }),
    );
    const run = await cli(["--chain", "ethereum_mainnet", "--out", out, "--wait", "2", SPIKE_YAML]);
    assert.equal(run.code, 1, run.stderr);
    assert.match(run.stderr, /the engine rejected v1 and is still running boot/);
    const reported = JSON.parse(run.stderr.slice(run.stderr.indexOf("["), run.stderr.lastIndexOf("]") + 1)) as {
      attributed: { monitor: string } | null;
    }[];
    assert.deepEqual(
      reported.map((e) => e.attributed?.monitor ?? null),
      ["USDC large transfer", null],
    );
  });

  it("--wait says acceptance is unconfirmed when the engine writes no status", async () => {
    const run = await cli(["--chain", "ethereum_mainnet", "--out", join(dir, "rules"), "--wait", "1", SPIKE_YAML]);
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /engine acceptance unconfirmed/);
  });
});
