// PUT /v1/teams/{team}/monitors sends the compile trigger (src/apply-queue.ts): one
// lookout.apply.v1 message per served network (and per network a monitor names) after the
// write, a refusal before the write when no queue is configured, and a 500 that leaves the
// stored revision, with details.current_revision, when the send fails.
import assert from "node:assert/strict";
import { MemoryApplyQueue, type ApplyMessage, type ApplyQueue } from "../../src/apply-queue.js";
import { assertMatchesContract } from "../../src/contract/openapi.js";
import { startTestServer, type TestServer } from "../support/server.js";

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

describe("apply sends the compile trigger", () => {
  let srv: TestServer;
  afterEach(async () => srv?.close());

  async function call(method: string, path: string, o: { body?: unknown; ifMatch?: string } = {}) {
    const res = await fetch(srv.url + path, {
      method,
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
        ...(o.ifMatch === undefined ? {} : { "if-match": o.ifMatch }),
      },
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  }

  async function planAndApply(monitors: unknown[], prune = false) {
    const rev = srv.team("acme").revision;
    const p = await call("POST", "/v1/teams/acme/plan", { body: { base_revision: rev, monitors, lookback: "7d" } });
    assert.equal(p.status, 200, JSON.stringify(p.body));
    return call("PUT", "/v1/teams/acme/monitors", {
      ifMatch: `"${rev}"`,
      body: { plan_id: p.body.plan_id, monitors, prune },
    });
  }

  it("sends one lookout.apply.v1 message per network for the new revision", async () => {
    srv = await startTestServer();
    const queue = srv.applyQueue as MemoryApplyQueue;
    const a = await planAndApply([M("A"), M("B")]);
    assert.equal(a.status, 200);
    assertMatchesContract("PUT", "/v1/teams/{team}/monitors", a.status, a.body);
    assert.equal(a.body.revision, 1);
    assert.deepEqual(queue.sent, [{ schema: "lookout.apply.v1", team: "acme", revision: 1, network: "ethereum_mainnet" }]);
  });

  it("recompiles the network of a deleted monitor", async () => {
    srv = await startTestServer();
    const queue = srv.applyQueue as MemoryApplyQueue;
    await planAndApply([M("A")]);
    const a = await planAndApply([], true);
    assert.equal(a.status, 200);
    assert.equal(a.body.revision, 2);
    assert.deepEqual(queue.sent.at(-1), { schema: "lookout.apply.v1", team: "acme", revision: 2, network: "ethereum_mainnet" });
  });

  it("re-sends the trigger for an apply that changes nothing, so re-running apply recovers a lost one", async () => {
    srv = await startTestServer();
    const queue = srv.applyQueue as MemoryApplyQueue;
    await planAndApply([M("A")]);
    const a = await planAndApply([M("A")]);
    assert.equal(a.status, 200);
    assert.equal(a.body.revision, 1);
    assert.equal(queue.sent.length, 2);
    assert.deepEqual(queue.sent[1], queue.sent[0]);
  });

  it("refuses with a 500 internal error, writing nothing, when no queue is configured", async () => {
    srv = await startTestServer({ applyQueue: null });
    const a = await planAndApply([M("A")]);
    assert.equal(a.status, 500);
    assertMatchesContract("PUT", "/v1/teams/{team}/monitors", a.status, a.body);
    assert.equal(a.body.error.code, "internal");
    assert.equal(srv.team("acme").revision, 0);
    assert.equal(srv.team("acme").monitors.length, 0);
  });

  it("refuses a no-change apply too when no queue is configured, rather than reporting success", async () => {
    srv = await startTestServer({ applyQueue: null });
    const a = await planAndApply([]);
    assert.equal(a.status, 500);
    assert.equal(a.body.error.code, "internal");
    assert.equal(srv.team("acme").revision, 0);
  });

  it("returns a 500 internal error when the send fails; the revision stays stored and re-applying re-sends", async () => {
    const sent: ApplyMessage[] = [];
    let fail = true;
    const flaky: ApplyQueue = {
      async send(messages) {
        if (fail) throw new Error("sqs unreachable");
        sent.push(...messages);
      },
    };
    srv = await startTestServer({ applyQueue: flaky });
    const a = await planAndApply([M("A")]);
    assert.equal(a.status, 500);
    assertMatchesContract("PUT", "/v1/teams/{team}/monitors", a.status, a.body);
    assert.deepEqual(Object.keys(a.body), ["error"]);
    assert.equal(a.body.error.code, "internal");
    assert.deepEqual(a.body.error.details, { current_revision: 1 });
    assert.ok(!JSON.stringify(a.body).includes("sqs unreachable"), "the cause stays in the log");
    assert.equal(srv.team("acme").revision, 1);

    fail = false;
    const again = await planAndApply([M("A")]);
    assert.equal(again.status, 200);
    assert.deepEqual(sent, [{ schema: "lookout.apply.v1", team: "acme", revision: 1, network: "ethereum_mainnet" }]);
  });

  it("a replay after the 500 is stale (412) when the failed apply advanced the revision", async () => {
    let fail = true;
    const flaky: ApplyQueue = {
      async send() {
        if (fail) throw new Error("sqs unreachable");
      },
    };
    srv = await startTestServer({ applyQueue: flaky });
    const p = await call("POST", "/v1/teams/acme/plan", { body: { base_revision: 0, monitors: [M("A")], lookback: "7d" } });
    const req = { ifMatch: '"0"', body: { plan_id: p.body.plan_id, monitors: [M("A")], prune: false } };
    const a = await call("PUT", "/v1/teams/acme/monitors", req);
    assert.equal(a.status, 500);
    fail = false;
    const replay = await call("PUT", "/v1/teams/acme/monitors", req);
    assert.equal(replay.status, 412);
    assert.equal(replay.body.error.details.current_revision, a.body.error.details.current_revision);
  });

  it("a replay after a failed no-change send can succeed: the revision did not advance", async () => {
    let fail = false;
    const flaky: ApplyQueue = {
      async send() {
        if (fail) throw new Error("sqs unreachable");
      },
    };
    srv = await startTestServer({ applyQueue: flaky });
    assert.equal((await planAndApply([M("A")])).status, 200);
    const p = await call("POST", "/v1/teams/acme/plan", { body: { base_revision: 1, monitors: [M("A")], lookback: "7d" } });
    const req = { ifMatch: '"1"', body: { plan_id: p.body.plan_id, monitors: [M("A")], prune: false } };
    fail = true;
    const a = await call("PUT", "/v1/teams/acme/monitors", req);
    assert.equal(a.status, 500);
    assert.equal(a.body.error.details.current_revision, 1);
    fail = false;
    const replay = await call("PUT", "/v1/teams/acme/monitors", req);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.revision, 1);
  });

  it("recovers a lost trigger for a deleted chain's last monitor: a fresh no-change apply still queues that chain", async () => {
    const sent: ApplyMessage[] = [];
    let fail = false;
    const flaky: ApplyQueue = {
      async send(messages) {
        if (fail) throw new Error("sqs unreachable");
        sent.push(...messages);
      },
    };
    srv = await startTestServer({ applyQueue: flaky });
    assert.equal((await planAndApply([M("A")])).status, 200);

    // Delete the team's last ethereum_mainnet monitor, and lose its trigger.
    fail = true;
    const del = await planAndApply([], true);
    assert.equal(del.status, 500);
    assert.equal(del.body.error.details.current_revision, 2);
    assert.equal(srv.team("acme").monitors.length, 0);
    assert.equal(sent.length, 1);

    // The stored set is now empty, so the change no longer names the chain; the recovery apply
    // still queues it because every served network is always included.
    fail = false;
    const again = await planAndApply([]);
    assert.equal(again.status, 200);
    assert.equal(again.body.revision, 2);
    assert.deepEqual(sent.at(-1), { schema: "lookout.apply.v1", team: "acme", revision: 2, network: "ethereum_mainnet" });
  });
});
