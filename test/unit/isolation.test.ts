// Team isolation on the write routes, with the same monitor and channel names on
// two teams, and the in-memory store's write-time checks. The DynamoDB suite runs
// the same isolation over HTTP.
import assert from "node:assert/strict";
import { assertMatchesContract } from "../../src/contract/openapi.js";
import { normalise } from "../../src/domain/monitors.js";
import { TeamStoreChannelSource } from "../../src/alerts/channels.js";
import { MemoryStores } from "../../src/store/memory.js";
import { startTestServer, type TestServer } from "../support/server.js";

const T = "/v1/teams/{team}";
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

describe("team isolation on writes", () => {
  let srv: TestServer;
  beforeEach(async () => {
    srv = await startTestServer();
    // globex gets the same channel and monitor names as acme; test-token is a member of acme only.
    srv.team("globex").channels.push({ name: "security", type: "slack", secret: "ct-globex" });
    srv.seedMonitors("globex", [M("A")]);
  });
  afterEach(async () => {
    await srv.close();
  });

  async function call(method: string, path: string, template: string, body?: unknown, h: Record<string, string> = {}) {
    const res = await fetch(srv.url + path, {
      method,
      headers: { authorization: "Bearer test-token", ...h },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const parsed = text ? JSON.parse(text) : undefined;
    assertMatchesContract(method, template, res.status, parsed);
    return { status: res.status, body: parsed };
  }

  it("a non-member cannot apply, add or delete on another team, even with matching names", async () => {
    const globex = structuredClone(srv.team("globex"));
    // A plan this caller holds for acme does not open globex.
    const p = await call("POST", "/v1/teams/acme/plan", `${T}/plan`, {
      base_revision: 0,
      monitors: [M("A")],
      lookback: "7d",
    });
    assert.equal(p.status, 200);
    const put = await call(
      "PUT",
      "/v1/teams/globex/monitors",
      `${T}/monitors`,
      { plan_id: p.body.plan_id, monitors: [M("A")], prune: true },
      { "if-match": `"${globex.revision}"` },
    );
    assert.equal(put.status, 404);
    const add = await call("POST", "/v1/teams/globex/channels", `${T}/channels`, {
      name: "ops",
      type: "slack",
      secret: "https://hooks.slack.com/services/T/B/x",
    });
    assert.equal(add.status, 404);
    assert.equal((await call("DELETE", "/v1/teams/globex/channels/security", `${T}/channels/{name}`)).status, 404);
    assert.deepEqual(srv.team("globex"), globex);
  });

  it("deleting a channel on one team leaves the same-named channel on another", async () => {
    assert.equal((await call("DELETE", "/v1/teams/acme/channels/security", `${T}/channels/{name}`)).status, 204);
    assert.deepEqual(
      srv.team("globex").channels.map((c) => c.name),
      ["security"],
    );
    assert.equal(srv.team("globex").monitors[0].name, "A");
  });
});

describe("the alert path's routing read", () => {
  it("returns a monitor's channels in order with ciphertext, scoped by team, through the ChannelSource adapter", async () => {
    const s = new MemoryStores();
    for (const slug of ["t", "u"]) {
      await s.teams.putTeam({ slug, name: slug, plan: "starter", limit: null });
      await s.teams.addChannel(slug, { name: "security", type: "slack" }, `ct-${slug}-security`);
      await s.teams.addChannel(slug, { name: "ops", type: "discord" }, `ct-${slug}-ops`);
    }
    await s.teams.applyMonitors("t", 0, [normalise(M("A", { channels: ["ops", "security"] }))]);
    const source = new TeamStoreChannelSource(s.teams);
    assert.deepEqual(await source.monitorChannels("t", "A"), [
      { name: "ops", type: "discord", secret: "ct-t-ops" },
      { name: "security", type: "slack", secret: "ct-t-security" },
    ]);
    assert.equal(await source.monitorChannels("t", "missing"), null);
    assert.equal(await source.monitorChannels("u", "A"), null, "another team's monitor of the same name");
    assert.equal(await source.monitorChannels("nobody", "A"), null);
  });
});

describe("MemoryTeamStore write-time checks", () => {
  it("applies the team's limit at write time, as the DynamoDB condition does", async () => {
    const s = new MemoryStores();
    await s.teams.putTeam({ slug: "t", name: "T", plan: "starter", limit: 1 });
    await s.teams.addChannel("t", { name: "security", type: "slack" }, "ct");
    const r = await s.teams.applyMonitors("t", 0, [normalise(M("A")), normalise(M("B"))]);
    assert.deepEqual(r, { ok: false, reason: "quota", limit: 1, count: 2 });
    assert.equal(s.teams.teams.get("t")!.revision, 0);
  });

  it("a limit lowered between the handler's check and the write answers quota_exceeded", async () => {
    const srv = await startTestServer();
    try {
      const teams = srv.stores.teams;
      const write = teams.applyMonitors.bind(teams);
      teams.applyMonitors = async (...args) => {
        srv.team("acme").limit = 1; // an operator downgrades the plan mid-request
        return write(...args);
      };
      const req = (method: string, path: string, body: unknown, h: Record<string, string> = {}) =>
        fetch(srv.url + path, {
          method,
          headers: { authorization: "Bearer test-token", ...h },
          body: JSON.stringify(body),
        }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
      const list = [M("A"), M("B")];
      const p = await req("POST", "/v1/teams/acme/plan", { base_revision: 0, monitors: list, lookback: "7d" });
      const a = await req(
        "PUT",
        "/v1/teams/acme/monitors",
        { plan_id: p.body.plan_id, monitors: list, prune: false },
        { "if-match": '"0"' },
      );
      assertMatchesContract("PUT", `${T}/monitors`, a.status, a.body);
      assert.equal(a.body.error.code, "quota_exceeded");
      assert.deepEqual(a.body.error.details, { limit: 1, after: 2 });
      assert.equal(srv.team("acme").revision, 0);
    } finally {
      await srv.close();
    }
  });
});
