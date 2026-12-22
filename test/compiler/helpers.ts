import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { parse as parseYaml } from "yaml";

import type { Monitor, TeamRules } from "../../src/compiler/index.js";

export const FIXTURES = new URL("../fixtures/phase0/", import.meta.url);
export const SPIKE_TEAM_ID = "team_01JDSPIKEACME0000000000000";

export function fixture(path: string): string {
  return readFileSync(new URL(path, FIXTURES), "utf8");
}

/**
 * A spike monitor file with its transaction status as the compiler now writes it: "Any", where the spike wrote
 * "Success" (golden.test.ts, difference 4).
 */
export function withAnyStatus(monitorFile: string): string {
  // A text replacement, not a parse and re-serialise: the expected bytes must not come from the compiler's own
  // serialiser, or a change to it would move both sides of the byte-for-byte check together.
  const doc = JSON.parse(monitorFile) as { match_conditions: { transactions: { status: string }[] } };
  const statuses = doc.match_conditions.transactions.map((t) => t.status);
  assert.deepEqual(statuses, ["Success"]);
  const parts = monitorFile.split('"status": "Success"');
  assert.equal(parts.length, 2, 'expected exactly one "status": "Success" in the fixture');
  return parts.join('"status": "Any"');
}

/** The spike's lookout.yaml as compiler input. */
export function spikeTeam(): TeamRules {
  const doc = parseYaml(fixture("lookout.yaml")) as { team: string; monitors: Monitor[] };
  return { slug: doc.team, id: SPIKE_TEAM_ID, monitors: doc.monitors };
}

export function monitor(overrides: Partial<Monitor> = {}): Monitor {
  return {
    name: "Bridge paused",
    network: "ethereum_mainnet",
    address: "0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD",
    events: ["event Paused(address account)"],
    expression: null,
    severity: "HIGH",
    channels: ["security"],
    enabled: true,
    ...overrides,
  };
}

export function team(slug: string, monitors: Monitor[], id = `team_${slug.replace(/-/g, "_")}`): TeamRules {
  return { slug, id, monitors };
}
