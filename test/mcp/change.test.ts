import assert from "node:assert/strict";
import { normalise } from "../../src/domain/monitors.js";
import type { Monitor } from "../../src/domain/types.js";
import { ApiError } from "../../src/errors.js";
import { applyChange, describeChange, type Change } from "../../src/mcp/change.js";

const M = (name: string, extra: Record<string, unknown> = {}) =>
  normalise({
    name,
    network: "ethereum_mainnet",
    address: "0x0000000000000000000000000000000000000001",
    events: ["event Upgraded(address indexed implementation)"],
    expression: null,
    severity: "HIGH",
    channels: ["security"],
    enabled: true,
    ...extra,
  }) as Monitor;
const change = (c: Partial<Change>): Change => ({ add: [], update: [], remove: [], ...c });
const refused = (current: Monitor[], c: Partial<Change>, message: RegExp) =>
  assert.throws(
    () => applyChange(current, change(c)),
    (e: unknown) => e instanceof ApiError && e.code === "validation_failed" && message.test(e.message),
  );

describe("applyChange", () => {
  const [a, b, c] = [M("A"), M("B", { expression: "x == 1" }), M("C")];
  const current = [a, b, c];
  const checked = M("Checked", { check: { type: "frequency", window_seconds: 60, threshold: 5 } });

  it("keeps every monitor the change does not name, as the same object and in order, and adds last", () => {
    const added = { ...M("D") };
    const next = applyChange(
      current,
      change({ add: [added], update: [{ name: "B", set: { severity: "INFO" } }], remove: ["C"] }),
    );
    assert.equal(next.length, 3);
    assert.strictEqual(next[0], a);
    assert.equal((next[1] as Monitor).name, "B");
    assert.deepEqual(next[2], added);
  });

  it("changes only the fields an update names", () => {
    const next = applyChange(current, change({ update: [{ name: "B", set: { severity: "INFO" } }] }));
    assert.deepEqual(next[1], { ...b, severity: "INFO" });
    assert.equal(b.severity, "HIGH");
  });

  it("clears an optional field set to null, and keeps a null expression as a value", () => {
    const addresses = ["0x0000000000000000000000000000000000000002", "0x0000000000000000000000000000000000000003"];
    const next = applyChange(
      current,
      change({ update: [{ name: "B", set: { address: null, addresses, expression: null } }] }),
    );
    const { address: _, ...rest } = b;
    assert.deepEqual(next[1], { ...rest, addresses, expression: null });
  });

  it("refuses an add whose name exists, and an update or remove whose name does not", () => {
    refused(current, { add: [{ ...a }] }, /"A" already exists/);
    refused(current, { update: [{ name: "Z", set: {} }] }, /no monitor named "Z"/);
    refused(current, { remove: ["Z"] }, /no monitor named "Z"/);
  });

  it("refuses a name used twice, and an update that sets the name", () => {
    refused(
      current,
      { update: [{ name: "A", set: { enabled: false } }], remove: ["A"] },
      /"A" is named more than once/,
    );
    refused(current, { remove: ["A", "A"] }, /more than once/);
    refused(current, { add: [{ ...M("D") }, { ...M("D") }] }, /more than once/);
    refused(current, { update: [{ name: "A", set: { name: "A2" } }] }, /cannot be renamed/);
  });

  it("answers a very long change quickly", () => {
    const started = Date.now();
    refused(current, { remove: Array.from({ length: 120_000 }, (_, i) => `${i}`) }, /no monitor named "0"/);
    assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
  });

  it("accepts an empty change and returns the same monitors", () => {
    const next = applyChange(current, change({}));
    assert.equal(next.length, 3);
    next.forEach((m, i) => assert.strictEqual(m, current[i]));
  });

  it("refuses a check in an add or an update, whatever its value", () => {
    refused(current, { add: [{ ...M("D"), check: { type: "rate_limit" } }] }, /"D".*check/);
    refused(current, { add: [{ ...M("D"), check: "anything" }] }, /check/);
    refused(current, { update: [{ name: "A", set: { check: { type: "unknown" } } }] }, /"A".*check/);
  });

  it("lets a stored monitor with a check be paused, removed or lose the check, and refuses other edits", () => {
    const list = [a, checked];
    const update = (set: Record<string, unknown>) => applyChange(list, change({ update: [{ name: "Checked", set }] }));
    assert.deepEqual(update({ enabled: false })[1], { ...checked, enabled: false });
    const { check: _, ...without } = checked;
    assert.deepEqual(update({ check: null, severity: "INFO" })[1], { ...without, severity: "INFO" });
    assert.deepEqual(applyChange(list, change({ remove: ["Checked"] })), [a]);
    assert.strictEqual(applyChange(list, change({ remove: ["A"] }))[0], checked);
    refused(list, { update: [{ name: "Checked", set: { severity: "INFO" } }] }, /"Checked".*check/);
    refused(list, { update: [{ name: "Checked", set: { enabled: true } }] }, /check/);
  });
});

describe("describeChange", () => {
  it("gives a new monitor whole, an update's old and new values, and a deleted name", () => {
    const current = [M("A"), M("B"), M("C")];
    const next = applyChange(
      current,
      change({
        add: [{ ...M("D") }],
        update: [{ name: "B", set: { severity: "INFO", expression: "x == 1" } }],
        remove: ["C"],
      }),
    );
    assert.deepEqual(describeChange(current, next), [
      {
        action: "update",
        name: "B",
        fields: { severity: { from: "HIGH", to: "INFO" }, expression: { from: null, to: "x == 1" } },
      },
      { action: "create", monitor: M("D") },
      { action: "delete", name: "C" },
    ]);
  });
});
