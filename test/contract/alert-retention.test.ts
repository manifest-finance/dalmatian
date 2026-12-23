// GET /alerts, GET /status and the MCP tool past an alert's 90 days, and what an apply does to the date of a
// monitor's last alert.
import assert from "node:assert/strict";
import { MemoryApplyQueue } from "../../src/apply-queue.js";
import { startMcpServer, type McpTestServer } from "../support/mcp.js";
import { KEPT, storedAlert } from "../support/alert-history.js";

const DAY = 24 * 3600_000;
const M = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  network: "ethereum_mainnet",
  address: "0x0000000000000000000000000000000000000001",
  events: ["event Upgraded(address indexed implementation)"],
  expression: null,
  severity: "HIGH",
  channels: ["security"],
  enabled: true,
  ...extra,
});

describe("alert retention over the API", () => {
  let s: McpTestServer;
  let clock: number;
  let queue: MemoryApplyQueue;
  beforeEach(async () => {
    clock = Date.now();
    queue = new MemoryApplyQueue();
    s = await startMcpServer({ now: () => clock, applyQueue: queue });
    s.seedMonitors("acme", [M("A"), M("B")]);
  });
  afterEach(() => s.close());

  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${s.url}/v1/teams/acme/${path}`, {
      method,
      headers: { authorization: `Bearer ${await s.cliToken()}`, "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const ids = async (query = "") => (await call("GET", `alerts${query}`)).body.alerts.map((a: { id: string }) => a.id);
  const lastAlert = async (name: string) =>
    (await call("GET", "status")).body.monitors.find((m: { name: string }) => m.name === name).last_alert_at;
  const apply = async (monitors: unknown[]) => {
    const revision = s.team("acme").revision;
    const p = await call("POST", "plan", { base_revision: revision, monitors, lookback: "7d" });
    assert.equal(p.status, 200, JSON.stringify(p.body));
    const body = { plan_id: p.body.plan_id, monitors, prune: true };
    return call("PUT", "monitors", body, { "if-match": `"${revision}"` });
  };
  /** An alert as the router leaves it: in history, with its date stored. */
  const fire = async (id: string, monitor: string, at: number) => {
    await s.stores.alerts.record("acme", storedAlert(id, monitor, at));
    await s.stores.alerts.recordLastAlert("acme", monitor, new Date(at).toISOString());
  };

  it("drops an alert past 90 days from /alerts and the MCP tool, and keeps its date in both statuses", async () => {
    const at = clock;
    await fire("1", "A", at);
    clock = at + KEPT;
    assert.deepEqual(await ids(), ["1"]);
    clock += 1;
    for (const q of ["", "?monitor=A", "?since=365d", "?since=99999d&monitor=A"]) assert.deepEqual(await ids(q), [], q);
    assert.equal(await lastAlert("A"), new Date(at).toISOString());
    assert.equal(await lastAlert("B"), null);
    for (const args of [{ team: "acme" }, { team: "acme", monitor: "A" }]) {
      const { data } = await s.callTool("get_status", args);
      assert.deepEqual(data.alerts.items, []);
    }
    const one = (await s.callTool("get_status", { team: "acme", monitor: "A" })).data;
    assert.equal(one.monitor.last_alert_at, new Date(at).toISOString());
  });

  it("keeps the date through an edit, and forgets it when the monitor is deleted", async () => {
    await fire("1", "A", clock);
    await fire("2", "B", clock);
    const at = new Date(clock).toISOString();
    assert.equal((await apply([M("A", { severity: "INFO" }), M("B")])).status, 200);
    clock += KEPT + DAY;
    assert.equal(await lastAlert("A"), at);
    assert.equal((await apply([M("B")])).status, 200);
    assert.equal((await apply([M("A"), M("B")])).status, 200);
    assert.equal(await lastAlert("A"), null, "a new monitor under an old name starts with no date");
    assert.equal(await lastAlert("B"), at);
  });

  it("removes the stored date when a monitor is deleted, and no other monitor's", async () => {
    await fire("1", "A", clock);
    await fire("2", "B", clock);
    assert.equal((await apply([M("B")])).status, 200);
    // Read from the store, past the alerts' 90 days: creating A again would remove its date as well and hide a miss.
    const left = await s.stores.alerts.summary("acme", ["A", "B"], clock + KEPT + 1);
    assert.equal(left.get("A")!.lastAlertAt, null);
    assert.equal(left.get("B")!.lastAlertAt, new Date(clock).toISOString());
  });

  it("a monitor created under an old name shows that name's alerts only while they are kept", async () => {
    await fire("1", "A", clock);
    const at = new Date(clock).toISOString();
    await apply([M("B")]);
    // An alert in flight when the monitor was deleted: its date lands after the delete.
    await s.stores.alerts.recordLastAlert("acme", "A", at);
    await apply([M("A"), M("B")]);
    assert.deepEqual([await ids("?monitor=A"), await lastAlert("A")], [["1"], at]);
    clock += KEPT + 1;
    assert.deepEqual([await ids("?monitor=A"), await lastAlert("A")], [[], null]);
  });

  it("an apply succeeds and is compiled when the dates cannot be removed", async () => {
    const alerts = s.stores.alerts;
    const waits: Record<string, () => Promise<void>> = {
      fails: () => Promise.reject(new Error("table down")),
      hangs: () => new Promise(() => {}),
    };
    for (const [how, forget] of Object.entries(waits)) {
      alerts.forgetLastAlerts = forget;
      const sent = queue.sent.length;
      const r = await apply([M("B"), M(how)]);
      assert.equal(r.status, 200, how);
      assert.equal(queue.sent.length, sent + 1, how);
    }
    assert.equal(s.logs.filter((l) => l.msg === "last alert dates not removed").length, 2);
  });
});
