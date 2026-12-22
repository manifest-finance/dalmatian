// Golden tests: the compiler reproduces the Phase 0 spike's hand-translated engine config.
//
// Deliberate differences from the spike, each asserted explicitly below:
//
// 1. Trigger arguments gain a fifth element, the reserved state-key prefix
//    ("<team ID>.<chain>.<name slug>"), so the argument layout is fixed before stateful checks arrive.
// 2. File and trigger names come from the monitor name (fileBase = "<team slug>_<slugify(name)>"). The spike
//    named its second monitor's files by hand ("acme_usdc_100k_transfer" for "USDC transfer over 100k");
//    the compiler names them "acme_usdc_transfer_over_100k".
// 3. The notify script drops the spike's provisional severity→tier mapping (tier is the constant "alert";
//    severity stays a label) and its LOOKOUT_SPIKE_DUMP debug hook. Covered in notify-script.test.ts.
// 4. The transaction condition's status is "Any", not the spike's "Success". Since upstream 1.7.0 a status
//    other than Any makes the engine fetch a receipt for every log-less transaction in every block; for an
//    event-only monitor Any matches the same transactions (see engineStatus in compile.ts).
//
// Everything else (monitor files, trigger names, script paths, key order, indentation, trailing newline) is
// byte-for-byte.

import assert from "node:assert/strict";

import { compile } from "../../src/compiler/index.js";
import { stableJson } from "../../src/compiler/json.js";
import { fixture, monitor, SPIKE_TEAM_ID, spikeTeam, withAnyStatus } from "./helpers.js";

function withStateKey(triggerFile: string, prefix: string): string {
  const doc = JSON.parse(triggerFile) as Record<string, { config: { arguments: string[] } }>;
  for (const trigger of Object.values(doc)) trigger.config.arguments.push(prefix);
  return stableJson(doc);
}

describe("golden: Phase 0 spike", () => {
  it("serialises JSON in the spike's byte layout", () => {
    for (const path of [
      "monitor.acme_usdc_large_transfer.json",
      "reload-v2/monitors/acme_usdc_large_transfer.json",
      "reload-v2/triggers/acme_usdc_large_transfer_notify.json",
    ]) {
      const text = fixture(path);
      assert.equal(stableJson(JSON.parse(text)), text, path);
    }
  });

  it("compiles the spike's USDC monitor to the hand-translated monitor file, byte for byte but for status Any (difference 4)", () => {
    const result = compile([spikeTeam()], "ethereum_mainnet", { previousVersion: "v1" });
    assert.deepEqual(result.errors, []);
    const files = result.snapshot.files;
    assert.equal(
      files["monitors/acme_usdc_large_transfer.json"],
      withAnyStatus(fixture("monitor.acme_usdc_large_transfer.json")),
    );
    assert.equal(
      files["monitors/acme_usdc_large_transfer.json"],
      withAnyStatus(fixture("reload-v2/monitors/acme_usdc_large_transfer.json")),
    );
  });

  it("compiles its trigger to the spike's v2 trigger, plus the reserved state-key argument (difference 1)", () => {
    const result = compile([spikeTeam()], "ethereum_mainnet", { previousVersion: "v1" });
    assert.deepEqual(result.errors, []);
    assert.equal(result.snapshot.version, "v2");
    assert.equal(
      result.snapshot.files["triggers/acme_usdc_large_transfer_notify.json"],
      withStateKey(
        fixture("reload-v2/triggers/acme_usdc_large_transfer_notify.json"),
        `${SPIKE_TEAM_ID}.ethereum_mainnet.usdc_large_transfer`,
      ),
    );
  });

  it("reproduces the spike's whole v2 snapshot, with differences 1, 2 and 4 only", () => {
    const acme = spikeTeam();
    acme.monitors.push(
      monitor({
        name: "USDC transfer over 100k",
        address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
        events: ["event Transfer(address indexed from, address indexed to, uint256 value)"],
        expression: "value >= 100000000000",
        channels: ["ops-webhook"],
      }),
    );
    const result = compile([acme], "ethereum_mainnet", { previousVersion: "v1" });
    assert.deepEqual(result.errors, []);

    const rename = (text: string) => text.replaceAll("acme_usdc_100k_transfer", "acme_usdc_transfer_over_100k");
    const expected: Record<string, string> = {
      "monitors/acme_usdc_large_transfer.json": withAnyStatus(
        fixture("reload-v2/monitors/acme_usdc_large_transfer.json"),
      ),
      "monitors/acme_usdc_transfer_over_100k.json": withAnyStatus(
        rename(fixture("reload-v2/monitors/acme_usdc_100k_transfer.json")),
      ),
      "triggers/acme_usdc_large_transfer_notify.json": withStateKey(
        fixture("reload-v2/triggers/acme_usdc_large_transfer_notify.json"),
        `${SPIKE_TEAM_ID}.ethereum_mainnet.usdc_large_transfer`,
      ),
      "triggers/acme_usdc_transfer_over_100k_notify.json": withStateKey(
        rename(fixture("reload-v2/triggers/acme_usdc_100k_transfer_notify.json")),
        `${SPIKE_TEAM_ID}.ethereum_mainnet.usdc_transfer_over_100k`,
      ),
    };
    const { "triggers/scripts/lookout_notify.py": script, ...rest } = result.snapshot.files;
    assert.deepEqual(rest, expected);
    assert.ok(script.includes("def envelopes("));
  });
});
