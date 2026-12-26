// Team management meets billing: only an owner opens the billing portal, while any member
// may still start an upgrade; and a team cannot be deleted while a real Checkout attempt is in progress, but can once
// the attempt settles. Against the production app with the fake Stripe.
import assert from "node:assert/strict";
import { assertMatchesContract } from "../../src/contract/openapi.js";
import type { Attempt } from "../../src/domain/billing.js";
import { FakeStripe } from "../support/fake-stripe.js";
import { startTestServer, USERS, type TestServer } from "../support/server.js";

describe("team management and billing", () => {
  let clock: number;
  let stripe: FakeStripe;
  let srv: TestServer;
  beforeEach(async () => {
    clock = Date.parse("2026-12-08T18:00:00Z");
    stripe = new FakeStripe();
    stripe.clock = () => clock;
    srv = await startTestServer({ now: () => clock, billing: { stripe, returnUrl: "https://lookout.test/billing/return" } });
  });
  afterEach(async () => {
    await srv.close();
  });

  async function call(method: string, path: string, template: string, o: { token?: string; body?: unknown } = {}) {
    const res = await fetch(srv.url + path, {
      method,
      headers: {
        authorization: `Bearer ${o.token ?? USERS.dev.token}`,
        ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    });
    const text = await res.text();
    const body = text ? JSON.parse(text) : undefined;
    assertMatchesContract(method, template, res.status, body);
    return { status: res.status, body };
  }
  const UPGRADE = "/v1/teams/{team}/upgrade";
  const start = (team: string, token?: string) =>
    call("POST", `/v1/teams/${team}/upgrade`, UPGRADE, { token, body: { plan: "pro" } });
  const poll = (team: string, token?: string) => call("GET", `/v1/teams/${team}/upgrade`, UPGRADE, { token });
  const del = (team: string) => call("DELETE", `/v1/teams/${team}`, "/v1/teams/{team}");
  const attempt = async (team: string, id: string): Promise<Attempt> => (await srv.stores.billing.getAttempt(team, id))!;
  const joinAcme = async (token: string) => {
    const inv = await call("POST", "/v1/teams/acme/invites", "/v1/teams/{team}/invites", { body: {} });
    assert.equal((await call("POST", "/v1/invites/accept", "/v1/invites/accept", { token, body: { code: inv.body.code } })).status, 200);
  };

  it("lets an owner open the portal and refuses a member, who may still start and follow an upgrade", async () => {
    await joinAcme(USERS.solo.token);
    const started = await start("acme", USERS.solo.token);
    assert.equal(started.status, 201);
    assert.equal((await poll("acme", USERS.solo.token)).body.upgrade.upgrade_id, started.body.upgrade_id);
    const before = stripe.calls.length;
    const refused = await call("POST", "/v1/teams/acme/billing-portal", "/v1/teams/{team}/billing-portal", {
      token: USERS.solo.token,
    });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error.code, "forbidden");
    assert.equal(stripe.calls.length, before, "refused before any Stripe call");
    assert.equal((await call("POST", "/v1/teams/acme/billing-portal", "/v1/teams/{team}/billing-portal")).status, 200);
  });

  it("refuses delete while a Checkout attempt is open or paid but unsynced, and deletes once it expires", async () => {
    assert.equal((await call("POST", "/v1/teams", "/v1/teams", { body: { name: "Harbor" } })).status, 201);
    const first = await start("harbor");
    assert.equal(first.body.state, "pending");
    const open = await del("harbor");
    assert.equal(open.status, 409);
    assert.equal(open.body.error.code, "team_not_empty");
    assert.match(open.body.error.message, /upgrade is in progress/);

    // Stripe expires the session; the next poll settles the attempt, and the team can go.
    const a = await attempt("harbor", first.body.upgrade_id);
    stripe.sessions.get(a.sessionId!)!.status = "expired";
    clock = a.expiresAt! + 1;
    assert.equal((await poll("harbor")).body.upgrade.state, "expired");
    assert.equal((await del("harbor")).status, 204);
    assert.equal((await poll("harbor")).status, 404);
    assert.ok(!(await call("GET", "/v1/me", "/v1/me")).body.teams.some((t: any) => t.slug === "harbor"));
  });

  it("keeps refusing delete while a paid attempt is processing", async () => {
    await call("POST", "/v1/teams", "/v1/teams", { body: { name: "Harbor" } });
    const first = await start("harbor");
    const a = await attempt("harbor", first.body.upgrade_id);
    stripe.pay(a.sessionId!);
    clock = a.expiresAt! + 1;
    assert.equal((await poll("harbor")).body.upgrade.state, "processing");
    const r = await del("harbor");
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, "team_not_empty");
  });

  it("refuses delete when the billing version moves between the check and the write, then checks again", async () => {
    await call("POST", "/v1/teams", "/v1/teams", { body: { name: "Harbor" } });
    const teams = srv.stores.teams;
    const real = teams.deleteTeam.bind(teams);
    let calls = 0;
    teams.deleteTeam = async (slug, revision, billingVersion, actor) => {
      calls += 1;
      // A subscription takes ownership just after the route read billing.
      if (calls === 1) {
        stripe.addSubscription({ id: "sub_1", status: "active", team: slug });
        teams.billing.set(slug, {
          ...(await srv.stores.billing.get(slug)),
          ownerSubscriptionId: "sub_1",
          ownerStatus: "active",
          version: billingVersion + 1,
        });
      }
      return real(slug, revision, billingVersion, actor);
    };
    const r = await del("harbor");
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, "subscription_active");
    assert.equal(calls, 1);
  });

  it("refuses the reservation, with no Checkout, when a delete commits while an upgrade request is under way", async () => {
    await call("POST", "/v1/teams", "/v1/teams", { body: { name: "Harbor" } });
    const billing = srv.stores.billing;
    const real = billing.reserve.bind(billing);
    let deleted = 0;
    billing.reserve = async (a, version) => {
      // The upgrade request found the team; the owner deletes it before the reservation commits.
      if (!deleted++) assert.equal((await del("harbor")).status, 204);
      return real(a, version);
    };
    const r = await start("harbor");
    assert.deepEqual([r.status, r.body.error.code], [404, "not_found"]);
    assert.equal(stripe.calls.filter((c) => c.method === "createSession").length, 0);
    assert.equal((await srv.stores.billing.get("harbor")).currentAttemptId, null);
  });
});
