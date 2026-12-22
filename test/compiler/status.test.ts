import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { attributeErrors, compile, readReloadStatus } from "../../src/compiler/index.js";
import { monitor, team } from "./helpers.js";

const snap = compile(
  [team("acme", [monitor(), monitor({ name: "Other" })]), team("globex", [monitor()])],
  "ethereum_mainnet",
).snapshot;

describe("reload status (report-back contract)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lookout-status-"));
    mkdirSync(join(dir, "status"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const write = (body: unknown) => writeFileSync(join(dir, "status/v1.json"), JSON.stringify(body));

  it("is pending until the engine writes a status for the version", () => {
    assert.deepEqual(readReloadStatus(dir, snap), { state: "pending" });
  });

  it("reports activation", () => {
    write({ version: "v1", state: "active", evaluated_at: "t", active_version: "v1", errors: [] });
    assert.deepEqual(readReloadStatus(dir, snap), { state: "active", activeVersion: "v1" });
  });

  it("reports a rejection, attributing errors by their monitor field only", () => {
    write({
      version: "v1",
      state: "rejected",
      evaluated_at: "t",
      active_version: "boot",
      errors: [
        { monitor: "globex: Bridge paused", message: "uses network 'x'" },
        { monitor: "ACME: Other ", message: "has an invalid expression" },
        { monitor: null, message: "triggers: failed to read directory" },
      ],
    });
    const status = readReloadStatus(dir, snap);
    assert.equal(status.state, "rejected");
    assert.deepEqual(
      status.state === "rejected" &&
        status.errors.map((e) => e.attributed && [e.attributed.team, e.attributed.monitor]),
      [["globex", "Bridge paused"], ["acme", "Other"], null],
    );
  });

  it("leaves a null-monitor error unattributed even when its message quotes a monitor", () => {
    // Diagnostic text can quote any name, such as another team's monitor that a failing one resembles. Matching
    // it would charge globex with a failure that is not globex's.
    const errors = attributeErrors(
      [
        { monitor: null, message: "monitor 'globex: Bridge paused' conflicts with a monitor that failed to load" },
        { monitor: null, message: "'acme: Other' and 'globex: Bridge paused'" },
      ],
      snap,
    );
    assert.deepEqual(
      errors.map((e) => e.attributed),
      [null, null],
    );
  });

  it("leaves an error naming a monitor outside the snapshot unattributed", () => {
    const [e] = attributeErrors([{ monitor: "initech: Bridge paused", message: "x" }], snap);
    assert.equal(e.attributed, null);
  });

  it("refuses a status file that breaks the contract", () => {
    write({ version: "v1", state: "maybe", errors: [] });
    assert.throws(() => readReloadStatus(dir, snap), /does not follow the reload status contract/);
  });
});
