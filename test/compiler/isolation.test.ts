// The isolation rule (compile.ts): one tenant's failures leave out only what failed.

import assert from "node:assert/strict";

import { compile, errorsForTeam } from "../../src/compiler/index.js";
import { monitor, spikeTeam, team } from "./helpers.js";

const MAINNET = "ethereum_mainnet";

describe("compile isolation", () => {
  it("compiles healthy tenants when another tenant's monitors fail", () => {
    const bad = team("globex", [
      monitor({ name: "Bad expression", expression: "account >== 5" }),
      monitor({ name: "Bad event", events: ["event X(uint256)"] }),
      monitor({ name: "Bad address", address: "0x12" }),
    ]);
    const { snapshot, errors } = compile([spikeTeam(), bad, team("initech", [monitor()])], MAINNET);
    assert.deepEqual(
      snapshot.monitors.map((m) => m.engineName),
      ["acme: USDC large transfer", "initech: Bridge paused"],
    );
    assert.deepEqual(
      errors.map((e) => [e.team, e.monitor, e.code]),
      [
        ["globex", "Bad expression", "invalid_expression"],
        ["globex", "Bad event", "invalid_event"],
        ["globex", "Bad address", "invalid_address"],
      ],
    );
    assert.deepEqual(errorsForTeam({ snapshot, errors }, "acme"), []);
    assert.equal(errorsForTeam({ snapshot, errors }, "globex").length, 3);
  });

  it("leaves out only the failing monitor inside a team", () => {
    const acme = team("acme", [monitor({ name: "Good" }), monitor({ name: "Bad", expression: "nope ==" })]);
    const { snapshot, errors } = compile([acme], MAINNET);
    assert.deepEqual(Object.keys(snapshot.files), [
      "monitors/acme_good.json",
      "triggers/acme_good_notify.json",
      "triggers/scripts/lookout_notify.py",
    ]);
    assert.deepEqual(
      errors.map((e) => [e.monitor, e.index]),
      [["Bad", 1]],
    );
  });

  it("leaves out a whole collision group but the rest of the team compiles", () => {
    const acme = team("acme", [monitor({ name: "A" }), monitor({ name: "a" }), monitor({ name: "Other" })]);
    const { snapshot, errors } = compile([acme], MAINNET);
    assert.deepEqual(
      snapshot.monitors.map((m) => m.monitor),
      ["Other"],
    );
    assert.deepEqual(
      errors.map((e) => e.code),
      ["name_collision", "name_collision"],
    );
  });

  it("leaves out a team with a team-level error and nothing else", () => {
    const { snapshot, errors } = compile([team("Bad Slug", [monitor()]), team("acme", [monitor()])], MAINNET);
    assert.deepEqual(
      snapshot.monitors.map((m) => m.team),
      ["acme"],
    );
    assert.deepEqual(
      errors.map((e) => [e.team, e.monitor, e.code]),
      [["Bad Slug", null, "invalid_team"]],
    );
  });

  it("rejects malformed monitors from an unvalidated caller instead of throwing", () => {
    const junk = [
      null,
      { ...monitor(), expression: 5 },
      { ...monitor({ name: "c" }), check: "frequency" },
      { ...monitor({ name: "s" }), severity: "LOW" },
    ];
    const { snapshot, errors } = compile([team("globex", junk as never), team("acme", [monitor()])], MAINNET);
    assert.deepEqual(
      snapshot.monitors.map((m) => m.team),
      ["acme"],
    );
    assert.deepEqual(
      errors.map((e) => [e.index, e.code, e.reason]),
      [
        [0, "invalid_monitor", "monitor must be an object"],
        [1, "invalid_monitor", "expression must be a string or null"],
        [2, "invalid_monitor", "check must be an object"],
        [3, "invalid_monitor", "severity must be INFO, HIGH or CRITICAL"],
      ],
    );
  });

  it("leaves out monitors the engine rejected earlier, matched by team and name", () => {
    const acme = team("acme", [monitor({ name: "Bridge paused" }), monitor({ name: "Other" })]);
    const { snapshot, errors } = compile([acme, team("globex", [monitor()])], MAINNET, {
      engineRejections: [{ team: "acme", monitor: "bridge PAUSED", reason: "unwatched network" }],
    });
    assert.deepEqual(
      snapshot.monitors.map((m) => m.engineName),
      ["acme: Other", "globex: Bridge paused"],
    );
    assert.deepEqual(errors, [
      {
        team: "acme",
        monitor: "Bridge paused",
        index: 0,
        code: "engine_rejected",
        reason: "the engine rejected this monitor: unwatched network",
      },
    ]);
  });

  it("records each included monitor so engine errors can be attributed", () => {
    const { snapshot } = compile([team("acme", [monitor()], "team_1")], MAINNET, { previousVersion: "v4" });
    assert.equal(snapshot.previousVersion, "v4");
    assert.deepEqual(snapshot.monitors, [
      {
        team: "acme",
        teamId: "team_1",
        monitor: "Bridge paused",
        index: 0,
        engineName: "acme: Bridge paused",
        file: "monitors/acme_bridge_paused.json",
      },
    ]);
  });
});
