// Ported from lookout-skills mock/monitors.test.ts. Changes: mocha's `it` for
// node:test's `test`; state is arranged through the test server's seams instead
// of mock.state; members are principals ("user:user_1") instead of emails.
import assert from "node:assert/strict";
import { assertMatchesContract } from "../../src/contract/openapi.js";
import type { Alert } from "../../src/domain/types.js";
import { startTestServer, type TestServer } from "../support/server.js";

describe("monitors contract (ported from mock/monitors.test.ts)", () => {
const test = it;
let mock: TestServer;
beforeEach(async () => { mock = await startTestServer(); });
afterEach(async () => { await mock.close(); });

const T = "/v1/teams/{team}";
async function call(method: string, path: string, template: string, o: { token?: string; body?: unknown; ifMatch?: string } = {}) {
  const res = await fetch(mock.url + path, {
    method,
    headers: {
      authorization: `Bearer ${o.token ?? "test-token"}`,
      ...(o.body ? { "content-type": "application/json" } : {}),
      ...(o.ifMatch === undefined ? {} : { "if-match": o.ifMatch }),
    },
    body: o.body ? JSON.stringify(o.body) : undefined,
  });
  const text = await res.text();
  const body = text ? JSON.parse(text) : undefined;
  assertMatchesContract(method, template, res.status, body);
  return { status: res.status, body };
}
const plan = (rev: number, monitors: unknown[], o: { team?: string; token?: string } = {}) =>
  call("POST", `/v1/teams/${o.team ?? "acme"}/plan`, `${T}/plan`, { token: o.token, body: { base_revision: rev, monitors, lookback: "7d" } });
const apply = (rev: number, planId: string, monitors: unknown[], o: { prune?: boolean; token?: string; ifMatch?: string } = {}) =>
  call("PUT", "/v1/teams/acme/monitors", `${T}/monitors`, {
    token: o.token, ifMatch: o.ifMatch ?? `"${rev}"`, body: { plan_id: planId, monitors, prune: o.prune ?? false },
  });
const M = (name: string, extra: Record<string, unknown> = {}) => ({
  name, network: "ethereum_mainnet", address: "0x0000000000000000000000000000000000000001",
  events: ["event Upgraded(address indexed implementation)"], expression: null, severity: "HIGH",
  channels: ["security"], enabled: true, ...extra,
});
const omit = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
const reorderKeys = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).reverse());
async function seed(monitors: unknown[]) {
  const rev = mock.team("acme").revision;
  const p = await plan(rev, monitors);
  const a = await apply(rev, p.body.plan_id, monitors, { prune: true });
  assert.equal(a.status, 200);
}
const acme = () => mock.team("acme");

test("plan then apply creates monitors and bumps the revision", async () => {
  const p = await plan(0, [M("Upgraded")]);
  assert.deepEqual(p.body.changes, [{ action: "create", name: "Upgraded" }]);
  const a = await apply(0, p.body.plan_id, [M("Upgraded")]);
  assert.equal(a.body.revision, 1); assert.equal(acme().monitors.length, 1);
  const list = await call("GET", "/v1/teams/acme/monitors", `${T}/monitors`);
  assert.equal(list.body.revision, 1); assert.equal(list.body.monitors[0].name, "Upgraded");
});

test("a plan id is opaque and cannot be computed by the client", async () => {
  const a = await plan(0, [M("A")]), b = await plan(0, [M("A")]);
  assert.notEqual(a.body.plan_id, b.body.plan_id);
});

test("a plan id issued to one caller is plan_required for another member", async () => {
  const p = await plan(0, [M("A")]);
  const r = await apply(0, p.body.plan_id, [M("A")], { token: "other-token" });
  assert.equal(r.status, 409); assert.equal(r.body.error.code, "plan_required");
  assert.equal(acme().monitors.length, 0); assert.equal(acme().revision, 0);
  assert.equal((await apply(0, p.body.plan_id, [M("A")])).status, 200);
});

test("a plan id issued for one team is plan_required for another", async () => {
  mock.team("globex").members.push("user:user_1");
  const g = await plan(0, [M("A", { channels: [] })], { team: "globex" });
  const r = await apply(0, g.body.plan_id, [M("A", { channels: [] })]);
  assert.equal(r.body.error.code, "plan_required");
});

test("apply without a plan for exactly this list is plan_required", async () => {
  const p = await plan(0, [M("A")]);
  assert.equal((await apply(0, p.body.plan_id, [M("A"), M("B")])).body.error.code, "plan_required");
  assert.equal((await apply(0, p.body.plan_id, [M("A", { severity: "INFO" })])).body.error.code, "plan_required");
  assert.equal((await apply(0, "made-up", [M("A")])).body.error.code, "plan_required");
  assert.equal(acme().monitors.length, 0); assert.equal(acme().revision, 0);
});

test("a plan id dies once the revision moves", async () => {
  const p = await plan(0, [M("A")]);
  await seed([M("Z")]);                                          // revision 1
  const r = await apply(1, p.body.plan_id, [M("A")], { prune: true });
  assert.equal(r.body.error.code, "plan_required");
  assert.deepEqual(acme().monitors.map((m) => m.name), ["Z"]);
});

test("stale revision is rejected on plan and apply with the current revision", async () => {
  await seed([M("A")]);                                          // revision 1
  const p = await plan(0, [M("A")]);
  assert.equal(p.status, 412); assert.equal(p.body.error.code, "stale_revision");
  assert.equal(p.body.error.details.current_revision, 1);
  const good = await plan(1, [M("A"), M("B")]);
  const a = await apply(1, good.body.plan_id, [M("A"), M("B")], { ifMatch: '"0"' });
  assert.equal(a.status, 412); assert.equal(a.body.error.details.current_revision, 1);
  assert.equal(acme().monitors.length, 1); assert.equal(acme().revision, 1);
});

test("the stale check comes before plan_required, plan_required before validation", async () => {
  const stale = await apply(5, "made-up", [{ junk: true }]);
  assert.equal(stale.body.error.code, "stale_revision");
  const noPlan = await apply(0, "made-up", [{ junk: true }]);
  assert.equal(noPlan.body.error.code, "plan_required");
});

test("deleting needs prune, names the monitors, and changes nothing without it", async () => {
  await seed([M("A"), M("B")]);
  const p = await plan(1, [M("A")]);
  assert.deepEqual(p.body.changes, [{ action: "delete", name: "B" }]);
  const refused = await apply(1, p.body.plan_id, [M("A")], { prune: false });
  assert.equal(refused.body.error.code, "prune_required"); assert.deepEqual(refused.body.error.details.names, ["B"]);
  assert.equal(acme().monitors.length, 2); assert.equal(acme().revision, 1);
  assert.equal((await apply(1, p.body.plan_id, [M("A")], { prune: true })).body.revision, 2);
  assert.equal(acme().monitors.length, 1);
});

test("re-applying an identical list is a no-op that keeps the revision", async () => {
  await seed([M("A")]);
  const p = await plan(1, [M("A")]);
  assert.deepEqual(p.body.changes, []);
  const a = await apply(1, p.body.plan_id, [M("A")]);
  assert.equal(a.status, 200); assert.equal(a.body.revision, 1);
});

test("a reason is optional, stored and returned as written", async () => {
  await seed([M("A", { reason: "Controls every other role" }), M("B")]);
  const list = await call("GET", "/v1/teams/acme/monitors", `${T}/monitors`);
  assert.equal(list.body.monitors.find((m: any) => m.name === "A").reason, "Controls every other role");
  assert.equal("reason" in list.body.monitors.find((m: any) => m.name === "B"), false);
});

test("a reason is one line of text, 1 to 300 characters", async () => {
  for (const reason of [42, "", "  ", "two\nlines", "two\u2028lines", "a".repeat(301)]) {
    const r = await plan(0, [M("A", { reason })]);
    assert.equal(r.status, 422, JSON.stringify(reason)); assert.equal(r.body.error.code, "validation_failed");
    assert.ok(r.body.error.details.errors.some((e: any) => e.monitor === "A" && e.field === "reason"), JSON.stringify(reason));
  }
  assert.equal((await plan(0, [M("A", { reason: "a".repeat(300) })])).status, 200);
});

test("an update lists the changed top-level fields", async () => {
  await seed([M("A")]);
  const p = await plan(1, [M("A", { severity: "CRITICAL", enabled: false })]);
  assert.equal(p.body.changes.length, 1);
  assert.equal(p.body.changes[0].action, "update");
  assert.deepEqual([...p.body.changes[0].fields].sort(), ["enabled", "severity"]);
  assert.equal(p.body.unchanged, 0);
  const a = await apply(1, p.body.plan_id, [M("A", { severity: "CRITICAL", enabled: false })]);
  assert.equal(a.body.revision, 2); assert.equal(a.body.monitors[0].severity, "CRITICAL");
});

test("address case, omitted defaults and key order are not an update", async () => {
  await seed([M("A", { address: "0xAbC0000000000000000000000000000000000001" })]);
  const p = await plan(1, [{ ...reorderKeys(omit(M("A"), ["expression", "enabled"])), address: "0xabc0000000000000000000000000000000000001" }]);
  assert.deepEqual(p.body.changes, []); assert.equal(p.body.unchanged, 1);
});

test("events and channels compare as sets", async () => {
  acme().channels.push({ name: "ops", type: "slack", secret: "encrypted" });
  const ev = ["event A(uint256 x)", "event B(address y)"];
  await seed([M("A", { events: ev, channels: ["security", "ops"] })]);
  const p = await plan(1, [M("A", { events: [...ev].reverse(), channels: ["ops", "security"] })]);
  assert.deepEqual(p.body.changes, []);
  const q = await plan(1, [M("A", { events: [ev[0]], channels: ["ops", "security"] })]);
  assert.deepEqual(q.body.changes, [{ action: "update", name: "A", fields: ["events"] }]);
});

test("a stored monitor is fully normalised", async () => {
  const input = omit(M("A", { address: "0xAbC0000000000000000000000000000000000001" }), ["expression", "enabled"]);
  await seed([input]);
  const got = (await call("GET", "/v1/teams/acme/monitors", `${T}/monitors`)).body.monitors[0];
  assert.equal(got.address, "0xabc0000000000000000000000000000000000001");
  assert.equal(got.expression, null); assert.equal(got.enabled, true);
});

test("plan reports usage and fits=false over the limit; apply is quota_exceeded", async () => {
  const list = Array.from({ length: 11 }, (_, i) => M(`m${i}`));
  const p = await plan(0, list);
  assert.equal(p.status, 200); assert.equal(p.body.fits, false);
  assert.deepEqual(p.body.usage, { monitors: { current: 0, after: 11, limit: 10 } });
  const a = await apply(0, p.body.plan_id, list);
  assert.equal(a.status, 403); assert.equal(a.body.error.code, "quota_exceeded");
  assert.deepEqual(a.body.error.details, { limit: 10, after: 11 });
  assert.equal(acme().monitors.length, 0); assert.equal(acme().revision, 0);
  const ok = await plan(0, list.slice(0, 10));
  assert.equal(ok.body.fits, true);
});

test("a null limit never rejects", async () => {
  acme().limit = null;
  const list = Array.from({ length: 50 }, (_, i) => M(`m${i}`));
  const p = await plan(0, list);
  assert.equal(p.body.fits, true); assert.equal(p.body.usage.monitors.limit, null);
  assert.equal((await apply(0, p.body.plan_id, list)).status, 200);
  assert.equal(acme().monitors.length, 50);
});

test("unknown monitor key such as filter_script is validation_failed, in plan and nothing is stored", async () => {
  const r = await plan(0, [M("A", { filter_script: "return true" })]);
  assert.equal(r.status, 422); assert.equal(r.body.error.code, "validation_failed");
  assert.deepEqual(r.body.error.details.errors.map((e: any) => [e.monitor, e.field]), [["A", "filter_script"]]);
  assert.equal(acme().revision, 0);
});

test("unknown channel, bad address, empty events, bad severity each name their field", async () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ channels: ["nope"] }, "channels"],
    [{ address: "0x123" }, "address"],
    [{ events: [] }, "events"],
    [{ events: ["Upgraded()"] }, "events"],
    [{ severity: "LOW" }, "severity"],
    [{ events: ["event A()", "event A()"] }, "events"],
    [{ channels: ["security", "security"] }, "channels"],
    [{ check: { type: "nope" } }, "check"],
    [{ check: { type: "frequency", window_seconds: 300, threshold: 3, extra: 1 } }, "check"],
    [{ check: { type: "frequency", window_seconds: 300, threshold: 3, constructor: 1 } }, "check"],   // inherited name, still unknown
    [{ check: { type: "frequency", window_seconds: 300 } }, "check"],
  ];
  for (const [extra, field] of cases) {
    const r = await plan(0, [M("A", extra)]);
    assert.equal(r.status, 422, JSON.stringify(extra)); assert.equal(r.body.error.code, "validation_failed");
    assert.ok(r.body.error.details.errors.some((e: any) => e.monitor === "A" && e.field === field), JSON.stringify(extra));
  }
  const missing = await plan(0, [omit(M("A"), ["severity"])]);
  assert.ok(missing.body.error.details.errors.some((e: any) => e.field === "severity"));
  const dup = await plan(0, [M("A"), M("A")]);
  assert.ok(dup.body.error.details.errors.some((e: any) => e.field === "name"));
});

test("apply validates after the plan check and changes nothing on failure", async () => {
  const good = [M("A")];
  const p = await plan(0, good);
  // plan_required wins over validation for a list nobody planned
  assert.equal((await apply(0, p.body.plan_id, [M("A", { severity: "LOW" })])).body.error.code, "plan_required");
  // a channel deleted between plan and apply makes the planned list invalid
  acme().channels = [];
  const r = await apply(0, p.body.plan_id, good);
  assert.equal(r.body.error.code, "validation_failed");
  assert.equal(acme().monitors.length, 0); assert.equal(acme().revision, 0);
});

test("unsupported network has its own code", async () => {
  const r = await plan(0, [M("A", { network: "solana_mainnet" })]);
  assert.equal(r.status, 422); assert.equal(r.body.error.code, "unsupported_network");
});

test("a non-member gets not_found on every monitor route", async () => {
  for (const [m, p, t] of [["GET", "/monitors", "/monitors"], ["GET", "/status", "/status"], ["GET", "/alerts", "/alerts"]] as const) {
    assert.equal((await call(m, `/v1/teams/globex${p}`, `${T}${t}`)).status, 404);
  }
  assert.equal((await plan(0, [], { team: "globex" })).status, 404);
});

test("backtest reports matches from fixtures and says unsupported for a check", async () => {
  mock.backtest.set("acme", "A", { matches: 3, samples: ["0xaa"] });
  const p = await plan(0, [M("A"), M("B", { check: { type: "frequency", window_seconds: 300, threshold: 3 } }), M("C")]);
  assert.deepEqual(p.body.backtest, [
    { name: "A", supported: true, matches: 3, samples: ["0xaa"] },
    { name: "B", supported: false, matches: null, samples: [] },
    { name: "C", supported: true, matches: 0, samples: [] },
  ]);
  await seed([M("A")]);
  const q = await plan(1, [M("A"), M("D")]);
  assert.deepEqual(q.body.backtest.map((b: any) => b.name), ["D"]);     // unchanged A is not listed
});

test("status reflects enabled as pending until compiled, then active, or paused", async () => {
  await seed([M("A"), M("B", { enabled: false })]);
  let s = (await call("GET", "/v1/teams/acme/status", `${T}/status`)).body;
  assert.equal(s.revision, 1);
  assert.deepEqual(s.monitors, [
    { name: "A", enabled: true, state: "pending", reason: "revision 1 is not compiled yet", compiled_at: null, last_alert_at: null, alerts_24h: 0 },
    { name: "B", enabled: false, state: "paused", compiled_at: null, last_alert_at: null, alerts_24h: 0 },
  ]);
  const at = "2026-12-21T20:00:00.000Z";
  await mock.stores.compileStatus.replace("ethereum_mainnet", new Map([["acme", { version: "v1", revision: 1, errors: [], compiledAt: at }]]));
  s = (await call("GET", "/v1/teams/acme/status", `${T}/status`)).body;
  assert.deepEqual(s.monitors, [
    { name: "A", enabled: true, state: "active", compiled_at: at, last_alert_at: null, alerts_24h: 0 },
    { name: "B", enabled: false, state: "paused", compiled_at: at, last_alert_at: null, alerts_24h: 0 },
  ]);
});

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const H = 3600_000;
const alert = (id: string, monitor: string, at: string): Alert =>
  ({ id, monitor, severity: "HIGH", at, network: "ethereum_mainnet", tx_hash: "0x" + id, summary: `alert ${id}` });

test("status counts alerts in the last 24 hours and shows the latest", async () => {
  await seed([M("A")]);
  const seeded = [alert("1", "A", ago(2 * H)), alert("2", "A", ago(30 * H)), alert("3", "A", ago(H))];
  await mock.seedAlerts("acme", seeded);
  const s = (await call("GET", "/v1/teams/acme/status", `${T}/status`)).body;
  assert.equal(s.monitors[0].alerts_24h, 2); assert.equal(s.monitors[0].last_alert_at, seeded[2].at);
});

test("alerts filter by monitor and since, newest first", async () => {
  await mock.seedAlerts("acme", [alert("1", "A", ago(30 * H)), alert("2", "B", ago(2 * H)), alert("3", "A", ago(H)), alert("4", "A", ago(3 * 24 * H))]);
  const ids = async (q: string) => (await call("GET", `/v1/teams/acme/alerts${q}`, `${T}/alerts`)).body.alerts.map((a: any) => a.id);
  assert.deepEqual(await ids(""), ["3", "2", "1", "4"]);
  assert.deepEqual(await ids("?monitor=A"), ["3", "1", "4"]);
  assert.deepEqual(await ids("?since=24h"), ["3", "2"]);
  assert.deepEqual(await ids("?since=2d&monitor=A"), ["3", "1"]);
  assert.deepEqual(await ids("?since=7d"), ["3", "2", "1", "4"]);
  assert.equal((await call("GET", "/v1/teams/acme/alerts?since=soon", `${T}/alerts`)).status, 422);
});

// Ported from the mock's match-capability tests. Changes: the mock accepts every status; this server
// also compiles what it validates, and the engine cannot honour "success" or "failure" on a function or
// transaction match, so those are refused here (see the last test).
const FN = "function sweep(address token, uint256 amount)";
const APPROVAL = "event Approval(address indexed owner, address indexed spender, uint256 value)";
const A2 = "0x0000000000000000000000000000000000000002", A3 = "0x00000000000000000000000000000000000000Ab";
const errs = async (m: Record<string, unknown>) => {
  const p = await plan(0, [m]);
  return p.status === 200 ? [] : p.body.error.details.errors.map((e: { field: string }) => e.field);
};

test("functions, transaction and addresses are accepted and stored in normal form", async () => {
  const m = { ...omit(M("Sweep"), ["events", "address"]), addresses: [A3, A2], functions: [FN], transaction: {} };
  const p = await plan(0, [m]);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  await apply(0, p.body.plan_id, [m]);
  const stored = acme().monitors[0];
  assert.deepEqual(stored.addresses, [A2, A3.toLowerCase()]);
  assert.deepEqual(stored.transaction, { status: "any", expression: null });
  assert.equal(stored.events, undefined);
  assert.equal((await plan(1, [{ ...m, addresses: [A2, A3] }])).body.changes.length, 0);
  const list = await call("GET", "/v1/teams/acme/monitors", `${T}/monitors`);
  assert.deepEqual(list.body.monitors[0].functions, [FN]);
});

test("a transaction-only monitor is accepted", async () => {
  assert.deepEqual(await errs({ ...omit(M("Big value"), ["events"]), transaction: { status: "any", expression: "value > 0" } }), []);
});

test("match combinations the engine could never fire on are rejected", async () => {
  const base = omit(M("X"), ["events"]);
  assert.deepEqual(await errs(base), ["events"]);
  assert.deepEqual(await errs({ ...M("X"), transaction: { status: "failure", expression: null } }), ["transaction"]);
  assert.deepEqual(await errs({ ...base, transaction: { status: "reverted", expression: null } }), ["transaction"]);
  assert.deepEqual(await errs({ ...base, transaction: { status: "any", expression: null, gas: 1 } }), ["transaction"]);
  assert.deepEqual(await errs({ ...base, functions: ["sweep(address,uint256)"] }), ["functions"]);
  assert.deepEqual(await errs({ ...base, functions: [] }), ["functions"]);
});

test("address and addresses are exclusive and addresses is bounded", async () => {
  const noAddr = omit(M("X"), ["address"]);
  assert.deepEqual(await errs({ ...M("X"), addresses: [A2, A3] }), ["address"]);
  assert.deepEqual(await errs(noAddr), ["address"]);
  assert.deepEqual(await errs({ ...noAddr, addresses: [A2] }), ["addresses"]);
  assert.deepEqual(await errs({ ...noAddr, addresses: [A2, A2.toUpperCase().replace("0X", "0x")] }), ["addresses"]);
  assert.deepEqual(await errs({ ...noAddr, addresses: [A2, "0x12"] }), ["addresses"]);
  const many = Array.from({ length: 21 }, (_, i) => "0x" + (i + 16).toString(16).padStart(40, "0"));
  assert.deepEqual(await errs({ ...noAddr, addresses: many }), ["addresses"]);
  assert.deepEqual(await errs({ ...noAddr, addresses: many.slice(1) }), []);
});

test("a monitor over several addresses counts once against the limit", async () => {
  acme().limit = 1;
  const p = await plan(0, [{ ...omit(M("Many"), ["address"]), addresses: [A2, A3] }]);
  assert.equal(p.body.fits, true);
});

test("eoa_approval needs the Approval event alone", async () => {
  const check = { type: "eoa_approval" };
  assert.deepEqual(await errs({ ...M("Approvals", { events: [APPROVAL] }), check }), []);
  assert.deepEqual(await errs({ ...M("Approvals"), check }), ["check"]);
  assert.deepEqual(await errs({ ...M("Approvals", { events: [APPROVAL], functions: [FN] }), check }), ["check"]);
  assert.deepEqual(await errs({ ...M("Approvals", { events: [APPROVAL] }), check: { ...check, threshold: 1 } }), ["check"]);
  // The compiler builds eoa_approval monitors, so what it would leave out is refused, as for a monitor with no check.
  assert.deepEqual(await errs({ ...M("Approvals", { events: [APPROVAL] }), check, expression: "amount > 1" }), ["expression"]);
});

test("what the compiler would leave out of the snapshot is refused at plan, not stored as active", async () => {
  const base = omit(M("X"), ["events"]);
  // success and failure need a receipt, which the engine would fetch for every log-less transaction of every block.
  assert.deepEqual(await errs({ ...base, functions: [FN], transaction: { status: "failure" } }), ["transaction"]);
  assert.deepEqual(await errs({ ...base, functions: [FN], transaction: { status: "success" } }), ["transaction"]);
  assert.deepEqual(await errs({ ...base, transaction: { status: "success" } }), ["transaction"]);
  assert.deepEqual(await errs({ ...M("X"), transaction: { status: "success" } }), []);
  assert.deepEqual(await errs({ ...base, transaction: { expression: "gas_used > 1" } }), ["transaction"]);
  assert.deepEqual(await errs({ ...base, transaction: { expression: "amount > 1" } }), ["transaction"]);
  // Conditions name parameters every listed event and function declares.
  assert.deepEqual(await errs({ ...base, functions: [FN], expression: "amount > 1" }), []);
  assert.deepEqual(await errs({ ...base, functions: [FN], expression: "value > 1" }), ["expression"]);
  assert.deepEqual(await errs({ ...M("X"), functions: [FN], expression: "amount > 1" }), ["expression"]);
  assert.deepEqual(await errs({ ...base, functions: ["function sweep(address, uint256 amount)"] }), ["functions"]);
  assert.deepEqual(await errs({ ...M("X", { events: ["event Broken(notatype x)"] }) }), ["events"]);
});

test("the compiler runs every check, so what it would leave out of a check monitor is refused as for any other", async () => {
  const unnamed = { events: ["event Transfer(address indexed, address indexed, uint256)"] };
  const depeg = {
    type: "depeg", pool: A2, token0_decimals: 6, token1_decimals: 6,
    warn_band: [0.99, 1.01], critical_band: [0.95, 1.05], feeds: [A2, A3],
  };
  assert.deepEqual(await errs(M("Mints", unnamed)), ["events"]);
  assert.deepEqual(await errs({ ...M("Mints", unnamed), check: depeg }), ["events"]);
  assert.deepEqual(await errs({ ...M("Mints", unnamed), check: { type: "frequency", window_seconds: 60, threshold: 2 } }), ["events"]);
});

test("each check that reads an event needs that event alone, and a window of at most 7 days", async () => {
  const TRANSFER = "event Transfer(address indexed from, address indexed to, uint256 value)";
  const ANSWER = "event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt)";
  const rate = { type: "rate_limit", direction: "mint", limit: "1000", decimals: 18, window_seconds: 3600 };
  const supply = { type: "supply_change", percent: 0.05, window_seconds: 3600, decimals: 18 };
  const oracle = { type: "oracle_change", percent: 0.05, window_seconds: 3600, decimals: 8 };
  assert.deepEqual(await errs({ ...M("A", { events: [TRANSFER] }), check: rate }), []);
  assert.deepEqual(await errs({ ...M("A", { events: [TRANSFER] }), check: supply }), []);
  assert.deepEqual(await errs({ ...M("A", { events: [ANSWER] }), check: oracle }), []);
  assert.deepEqual(await errs({ ...M("A"), check: rate }), ["check"]);
  assert.deepEqual(await errs({ ...M("A", { events: [TRANSFER, APPROVAL] }), check: supply }), ["check"]);
  assert.deepEqual(await errs({ ...M("A", { events: [TRANSFER] }), check: oracle }), ["check"]);
  const frequency = { type: "frequency", threshold: 3 };
  assert.deepEqual(await errs({ ...M("A"), check: { ...frequency, window_seconds: 7 * 86400 } }), []);
  assert.deepEqual(await errs({ ...M("A"), check: { ...frequency, window_seconds: 7 * 86400 + 1 } }), ["check"]);
});
});
