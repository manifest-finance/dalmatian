// A person in no team has a personal team: listed by /v1/me and readable without a
// record, written on the first change, and never reachable by anyone else.
import assert from "node:assert/strict";
import { assertMatchesContract } from "../../src/contract/openapi.js";
import { personalSlug } from "../../src/domain/personal.js";
import { startTestServer, USERS, type TestServer } from "../support/server.js";

const T = "/v1/teams/{team}";
const SOLO = personalSlug(USERS.solo.id);
const SOLO2 = personalSlug(USERS.solo2.id);
const M = (name: string) => ({
  name,
  network: "ethereum_mainnet",
  address: "0x0000000000000000000000000000000000000001",
  events: ["event Upgraded(address indexed implementation)"],
  expression: null,
  severity: "HIGH",
  channels: ["security"],
  enabled: true,
});
const channel = (name: string) => ({ name, type: "slack", secret: `https://hooks.slack.com/services/T/B/${name}` });

describe("personal team", () => {
  let srv: TestServer;
  beforeEach(async () => {
    srv = await startTestServer();
  });
  afterEach(async () => {
    await srv.close();
  });

  const stored = (slug: string) => srv.stores.teams.teams.has(slug);
  const personalTeams = () => [...srv.stores.teams.teams.values()].filter((t) => t.plan === "personal");

  async function call(
    token: string,
    method: string,
    path: string,
    template: string,
    body?: unknown,
    h: Record<string, string> = {},
  ) {
    const res = await fetch(srv.url + path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...h },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const parsed = text ? JSON.parse(text) : undefined;
    assertMatchesContract(method, template, res.status, parsed);
    return { status: res.status, body: parsed };
  }
  const solo = (method: string, path: string, template: string, body?: unknown, h?: Record<string, string>) =>
    call(USERS.solo.token, method, path, template, body, h);
  const addChannel = (token: string, slug: string, name: string) =>
    call(token, "POST", `/v1/teams/${slug}/channels`, `${T}/channels`, channel(name));
  async function apply(slug: string, revision: number, monitors: unknown[]) {
    const p = await solo("POST", `/v1/teams/${slug}/plan`, `${T}/plan`, {
      base_revision: revision,
      monitors,
      lookback: "7d",
    });
    assert.equal(p.status, 200);
    const put = await solo(
      "PUT",
      `/v1/teams/${slug}/monitors`,
      `${T}/monitors`,
      { plan_id: p.body.plan_id, monitors, prune: true },
      { "if-match": `"${revision}"` },
    );
    return { plan: p, put };
  }

  it("a person with no team sees one personal team and nothing is written", async () => {
    const me = await solo("GET", "/v1/me", "/v1/me");
    assert.equal(me.status, 200);
    assert.deepEqual(me.body.teams, [
      { slug: SOLO, name: "Personal", plan: "personal", monitors: { current: 0, limit: 10 }, role: "owner" },
    ]);
    assert.equal(stored(SOLO), false);
  });

  it("reads on the personal team answer empty and write nothing", async () => {
    for (const r of ["channels", "monitors", "status", "alerts", "tokens"]) {
      assert.equal((await solo("GET", `/v1/teams/${SOLO}/${r}`, `${T}/${r}`)).status, 200, r);
    }
    assert.deepEqual((await solo("GET", `/v1/teams/${SOLO}/channels`, `${T}/channels`)).body, { channels: [] });
    const monitors = (await solo("GET", `/v1/teams/${SOLO}/monitors`, `${T}/monitors`)).body;
    assert.equal(monitors.revision, 0);
    assert.deepEqual(monitors.monitors, []);
    assert.equal(stored(SOLO), false);
  });

  it("the first write creates the team, and plan and apply work on it", async () => {
    assert.equal((await addChannel(USERS.solo.token, SOLO, "security")).status, 201);
    assert.equal(stored(SOLO), true);
    const { put } = await apply(SOLO, 0, [M("A")]);
    assert.equal(put.status, 200);
    const me = await solo("GET", "/v1/me", "/v1/me");
    assert.deepEqual(me.body.teams, [
      { slug: SOLO, name: "Personal", plan: "personal", monitors: { current: 1, limit: 10 }, role: "owner" },
    ]);
    assert.deepEqual(srv.team(SOLO).members, [`user:${USERS.solo.id}`]);
    assert.equal(personalTeams().length, 1);
  });

  it("an 11th monitor is refused by quota", async () => {
    await addChannel(USERS.solo.token, SOLO, "security");
    const { plan, put } = await apply(
      SOLO,
      0,
      Array.from({ length: 11 }, (_, i) => M(`m${i}`)),
    );
    assert.equal(plan.body.fits, false);
    assert.equal(put.body.error.code, "quota_exceeded");
    assert.equal(put.body.error.details.limit, 10);
  });

  it("a person already in a team gets no personal team", async () => {
    const dev = personalSlug(USERS.dev.id);
    const me = await call(USERS.dev.token, "GET", "/v1/me", "/v1/me");
    assert.deepEqual(
      me.body.teams.map((t: { slug: string }) => t.slug),
      ["acme"],
    );
    assert.equal((await call(USERS.dev.token, "GET", `/v1/teams/${dev}/monitors`, `${T}/monitors`)).status, 404);
    assert.equal((await addChannel(USERS.dev.token, dev, "ops")).status, 404);
    assert.equal(stored(dev), false);
  });

  it("feedback from a person in no team is stored under the personal slug and creates no team", async () => {
    const FB = `${T}/feedback`;
    const gap = { type: "gap", message: "Wanted: absence alerts" };
    assert.equal((await solo("POST", `/v1/teams/${SOLO}/feedback`, FB, gap)).status, 201);
    assert.equal(
      (await solo("POST", `/v1/teams/${SOLO}/feedback`, FB, { type: "bug", message: "status hangs" })).status,
      201,
    );
    assert.equal(stored(SOLO), false);
    assert.deepEqual(
      srv.stores.feedback.submissions.map((f) => f.team),
      [SOLO, SOLO],
    );
    await srv.stores.teams.addMember("acme", `user:${USERS.solo.id}`);
    const me = await solo("GET", "/v1/me", "/v1/me");
    assert.deepEqual(
      me.body.teams.map((t: { slug: string }) => t.slug),
      ["acme"],
    );
  });

  it("one person cannot reach another's personal team", async () => {
    assert.notEqual(SOLO, SOLO2);
    const other = USERS.solo2.token;
    assert.equal((await call(other, "GET", `/v1/teams/${SOLO}/monitors`, `${T}/monitors`)).status, 404);
    assert.equal((await addChannel(other, SOLO, "ops")).status, 404);
    assert.equal(stored(SOLO), false);

    await addChannel(USERS.solo.token, SOLO, "security");
    assert.equal((await call(other, "GET", `/v1/teams/${SOLO}/monitors`, `${T}/monitors`)).status, 404);
    assert.equal((await addChannel(other, SOLO, "ops")).status, 404);
    assert.deepEqual(
      srv.team(SOLO).channels.map((c) => c.name),
      ["security"],
    );
    assert.deepEqual(srv.team(SOLO).members, [`user:${USERS.solo.id}`]);
  });

  it("a team token gets no personal team", async () => {
    const issued = await call(USERS.dev.token, "POST", "/v1/teams/acme/tokens", `${T}/tokens`, { name: "ci" });
    assert.equal(issued.status, 201);
    const token = issued.body.token;
    const me = await call(token, "GET", "/v1/me", "/v1/me");
    assert.deepEqual(
      me.body.teams.map((t: { slug: string }) => t.slug),
      ["acme"],
    );
    const own = personalSlug(me.body.user.id);
    assert.equal((await call(token, "GET", `/v1/teams/${own}/monitors`, `${T}/monitors`)).status, 404);
    assert.equal((await addChannel(token, own, "ops")).status, 404);
    assert.equal(stored(own), false);
  });

  it("concurrent first writes end in one team with both channels", async () => {
    const [a, b] = await Promise.all([
      addChannel(USERS.solo.token, SOLO, "a"),
      addChannel(USERS.solo.token, SOLO, "b"),
    ]);
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    const listed = await solo("GET", `/v1/teams/${SOLO}/channels`, `${T}/channels`);
    assert.deepEqual(listed.body.channels.map((c: { name: string }) => c.name).sort(), ["a", "b"]);
    assert.equal(personalTeams().length, 1);
  });

  it("a first request that loses the race to the person's own other request still reaches the team", async () => {
    // The other request stores the team after this one's membership read and before its team listing.
    const teams = srv.stores.teams;
    const listTeams = teams.listTeams.bind(teams);
    let raced = false;
    teams.listTeams = async (principals) => {
      if (!raced && principals.includes(`user:${USERS.solo.id}`)) {
        raced = true;
        await teams.createPersonalTeam({ slug: SOLO, name: "Personal", plan: "personal", limit: 10 }, principals[0]);
      }
      return listTeams(principals);
    };
    assert.equal((await addChannel(USERS.solo.token, SOLO, "security")).status, 201);
    assert.equal(raced, true);
    assert.equal(personalTeams().length, 1);
  });

  it("a read that races the person's own first write still reaches the team", async () => {
    // The write stores the team after this read's team listing and before its check for a record at the slug.
    const teams = srv.stores.teams;
    const teamExists = teams.teamExists.bind(teams);
    let raced = false;
    teams.teamExists = async (slug) => {
      if (!raced) {
        raced = true;
        await teams.createPersonalTeam(
          { slug: SOLO, name: "Personal", plan: "personal", limit: 10 },
          `user:${USERS.solo.id}`,
        );
        await teams.addChannel(SOLO, { name: "security", type: "slack" }, "ct");
      }
      return teamExists(slug);
    };
    const listed = await solo("GET", `/v1/teams/${SOLO}/channels`, `${T}/channels`);
    assert.equal(raced, true);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body, { channels: [{ name: "security", type: "slack" }] });
  });

  it("a record already at the personal slug that the caller is not a member of is neither read nor taken over", async () => {
    await srv.stores.teams.putTeam({ slug: SOLO, name: "Taken", plan: "starter", limit: 3 });
    await srv.seedAlerts(SOLO, [
      {
        id: "a1",
        monitor: "A",
        severity: "HIGH",
        at: new Date().toISOString(),
        network: "ethereum_mainnet",
        tx_hash: "0xa1",
        summary: "alert a1",
      },
    ]);
    assert.equal((await solo("GET", `/v1/teams/${SOLO}/alerts`, `${T}/alerts`)).status, 404);
    assert.equal((await addChannel(USERS.solo.token, SOLO, "ops")).status, 404);
    const t = srv.team(SOLO);
    assert.deepEqual(
      { name: t.name, plan: t.plan, limit: t.limit, members: t.members, channels: t.channels },
      { name: "Taken", plan: "starter", limit: 3, members: [], channels: [] },
    );
  });
});
