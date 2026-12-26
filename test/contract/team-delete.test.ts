// DELETE /v1/teams/{team} and the team's subscriptions: Stripe's answer decides, not the recorded status; a
// subscription that has not ended is refused unless the owner sends cancel_subscription; and nothing is canceled for a
// delete that is refused for another reason. Against the production app with the fake Stripe.
import assert from "node:assert/strict";
import { assertMatchesContract } from "../../src/contract/openapi.js";
import { emptyBilling, isLive, type SubscriptionStatus } from "../../src/domain/billing.js";
import { FakeStripe } from "../support/fake-stripe.js";
import { startTestServer, USERS, type TestServer } from "../support/server.js";

const TEAM = "/v1/teams/{team}";
const CANCEL = { cancel_subscription: true };

describe("DELETE /v1/teams/{team} and the team's subscriptions", () => {
  let stripe: FakeStripe;
  let srv: TestServer;
  const clock = Date.parse("2026-12-23T18:00:00Z");
  beforeEach(async () => {
    stripe = new FakeStripe();
    stripe.clock = () => clock;
    srv = await startTestServer({
      now: () => clock,
      billing: { stripe, returnUrl: "https://lookout.test/billing/return" },
    });
    assert.equal((await call("POST", "/v1/teams", "/v1/teams", { body: { name: "Lab" } })).status, 201);
  });
  afterEach(async () => {
    await srv.close();
  });

  /** `raw` sends that text as the body, whatever it holds. */
  async function call(
    method: string,
    path: string,
    template: string,
    o: { token?: string; body?: unknown; raw?: string } = {},
  ) {
    const sent = o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body));
    const res = await fetch(srv.url + path, {
      method,
      headers: {
        authorization: `Bearer ${o.token ?? USERS.dev.token}`,
        ...(sent !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: sent,
    });
    const text = await res.text();
    const body = text ? JSON.parse(text) : undefined;
    assertMatchesContract(method, template, res.status, body);
    return { status: res.status, body };
  }
  const del = (body?: unknown, token?: string) => call("DELETE", "/v1/teams/lab", TEAM, { body, token });
  const code = (r: { body: any }) => r.body.error.code;
  const deleted = () => srv.stores.teams.deleted.has("lab");
  const inStripe = (id = "sub_1") => stripe.subscriptions.get(id)!.status;
  const billing = () => srv.stores.billing.get("lab");
  const monitor = { name: "m", network: "ethereum_mainnet", address: "0x" + "ab".repeat(20), severity: "HIGH", channels: [] };

  /** The team's owner subscription, as recorded and as Stripe has it. */
  const subscribe = (recorded: SubscriptionStatus | null, status: string) => {
    stripe.addSubscription({ id: "sub_1", status, team: "lab", customer: "cus_1" });
    srv.stores.teams.billing.set("lab", {
      ...emptyBilling("lab"),
      customerId: "cus_1",
      ownerSubscriptionId: "sub_1",
      ownerStatus: recorded,
      plan: "pro",
      basePlan: "personal",
      baseLimit: 10,
      version: 3,
    });
  };
  /** Runs `then` right after the first call of a Stripe method has answered. */
  const after = (method: "listSubscriptions" | "cancelSubscription", then: () => unknown) => {
    const real = (stripe[method] as (...a: any[]) => Promise<any>).bind(stripe);
    let done = false;
    (stripe as any)[method] = async (...args: unknown[]) => {
      const r = await real(...args);
      if (!done) {
        done = true;
        await then();
      }
      return r;
    };
  };

  for (const [recorded, status] of [
    ["unpaid", "unpaid"],
    ["paused", "paused"],
    ["incomplete", "incomplete"],
    ["active", "active"],
    ["trialing", "trialing"],
    ["past_due", "past_due"],
    ["unpaid", "active"],
    ["canceled", "active"],
    ["active", "unpaid"],
  ] as [SubscriptionStatus, string][]) {
    it(`refuses a subscription that is ${status} in Stripe and recorded ${recorded}, and ends it only when told to`, async () => {
      subscribe(recorded, status);
      const before = await billing();
      for (const body of [undefined, {}, { cancel_subscription: false }]) {
        const r = await del(body);
        assert.deepEqual([r.status, code(r)], [409, "subscription_active"]);
        assert.deepEqual(r.body.error.details.teams, ["lab"]);
        assert.match(r.body.error.message, /billing portal.*cancel_subscription: true.*no refund/);
      }
      assert.equal(inStripe(), status);
      assert.deepEqual(await billing(), before);
      assert.ok(!deleted());

      assert.equal((await del(CANCEL)).status, 204);
      assert.equal(inStripe(), "canceled");
      assert.equal(stripe.count("cancelSubscription"), 1);
      assert.equal(stripe.refunds.size, 0);
      assert.equal((await billing()).ownerStatus, "canceled");
      assert.ok(deleted());
    });
  }

  for (const [recorded, status] of [
    ["canceled", "canceled"],
    ["incomplete", "incomplete_expired"],
    ["active", "canceled"],
    ["past_due", "canceled"],
  ] as [SubscriptionStatus, string][]) {
    it(`deletes without asking when Stripe reports ${status} (recorded ${recorded})`, async () => {
      subscribe(recorded, status);
      assert.equal((await del()).status, 204);
      assert.equal(stripe.count("cancelSubscription"), 0);
      assert.ok(deleted());
      assert.equal(isLive((await billing()).ownerStatus), false);
    });
  }

  it("finds a paid subscription of a customer with no recorded owner", async () => {
    srv.stores.teams.billing.set("lab", { ...emptyBilling("lab"), customerId: "cus_1", version: 1 });
    stripe.addSubscription({ id: "sub_1", status: "active", team: "lab", customer: "cus_1", latestInvoice: "in_1" });
    stripe.addInvoice("in_1", "pi_1", 9900);
    stripe.addSession({ id: "cs_1", subscription: "sub_1", invoice: "in_1", customer: "cus_1" });
    assert.equal(code(await del()), "subscription_active");
    assert.equal(inStripe(), "active");
    assert.equal((await del(CANCEL)).status, 204);
    assert.equal(inStripe(), "canceled");
    assert.equal(stripe.refunds.size, 0);
  });

  it("refunds only a second payment no webhook has reported yet, and leaves another team's subscription", async () => {
    subscribe("active", "active");
    stripe.addSubscription({ id: "sub_dup", status: "active", team: "lab", customer: "cus_1", latestInvoice: "in_dup" });
    stripe.addInvoice("in_dup", "pi_dup", 9900);
    stripe.addSession({ id: "cs_dup", subscription: "sub_dup", invoice: "in_dup", customer: "cus_1" });
    stripe.addSubscription({ id: "sub_other", status: "active", team: "acme", customer: "cus_1" });
    assert.equal((await del(CANCEL)).status, 204);
    assert.deepEqual(["sub_1", "sub_dup", "sub_other"].map((id) => inStripe(id)), ["canceled", "canceled", "active"]);
    assert.deepEqual(
      [...stripe.refunds.values()].map((r) => [r.payment_intent, r.amount]),
      [["pi_dup", 9900]],
    );
  });

  for (const method of ["listSubscriptions", "getSubscription"] as const) {
    it(`answers 503 with nothing written when Stripe cannot answer (${method})`, async () => {
      subscribe("canceled", "unpaid");
      // The recorded owner is not among the customer's subscriptions, so it is read by itself.
      if (method === "getSubscription") stripe.subscriptions.get("sub_1")!.customer = "cus_other";
      const before = await billing();
      stripe.fail(method);
      assert.equal((await del(CANCEL)).status, 503);
      assert.equal(stripe.count("cancelSubscription"), 0);
      assert.deepEqual(await billing(), before);
      assert.ok(!deleted());
      assert.equal((await del(CANCEL)).status, 204);
    });
  }

  it("answers 503 for a team with a Stripe customer when billing is not configured", async () => {
    await srv.close();
    srv = await startTestServer({ now: () => clock });
    await call("POST", "/v1/teams", "/v1/teams", { body: { name: "Lab" } });
    subscribe("unpaid", "unpaid");
    assert.equal((await del(CANCEL)).status, 503);
    assert.ok(!deleted());
  });

  it("cancels nothing for a team with monitors or an upgrade in progress, and names that first", async () => {
    subscribe("unpaid", "unpaid");
    srv.seedMonitors("lab", [monitor]);
    for (const body of [undefined, CANCEL]) {
      const r = await del(body);
      assert.deepEqual([r.status, code(r)], [409, "team_not_empty"]);
      assert.match(r.body.error.message, /monitor/);
    }
    srv.seedMonitors("lab", []);
    const started = await call("POST", "/v1/teams/lab/upgrade", "/v1/teams/{team}/upgrade", { body: { plan: "pro" } });
    assert.equal(started.status, 201);
    const reads = stripe.count("listSubscriptions");
    for (const body of [undefined, CANCEL]) {
      const r = await del(body);
      assert.deepEqual([r.status, code(r)], [409, "team_not_empty"]);
      assert.match(r.body.error.message, /upgrade is in progress/);
    }
    assert.equal(stripe.count("listSubscriptions"), reads, "refused before Stripe is asked");
    assert.equal(inStripe(), "unpaid");
  });

  it("cancels nothing for a caller who may not delete the team", async () => {
    subscribe("active", "active");
    const inv = await call("POST", "/v1/teams/lab/invites", "/v1/teams/{team}/invites", { body: {} });
    const accept = { token: USERS.solo.token, body: { code: inv.body.code } };
    assert.equal((await call("POST", "/v1/invites/accept", "/v1/invites/accept", accept)).status, 200);
    assert.equal((await del(CANCEL, USERS.solo.token)).status, 403);
    const made = await call("POST", "/v1/teams/lab/tokens", "/v1/teams/{team}/tokens", { body: { name: "ci" } });
    assert.equal((await del(CANCEL, made.body.token)).status, 422);
    assert.equal(stripe.calls.length, 0);
  });

  it("deletes a team that never paid as before, with no body, an empty one or {}, and asks Stripe nothing", async () => {
    for (const [i, o] of [{}, { raw: "" }, { body: {} }].entries()) {
      await call("POST", "/v1/teams", "/v1/teams", { body: { name: `Free ${i}` } });
      assert.equal((await call("DELETE", `/v1/teams/free-${i}`, TEAM, o)).status, 204);
    }
    assert.equal(stripe.calls.length, 0);
  });

  const alert = (id: string, when: string) => ({
    id,
    monitor: "m",
    severity: "INFO" as const,
    at: when,
    network: "ethereum_mainnet",
    tx_hash: "0x" + "a".repeat(64),
    summary: "s",
  });
  /** Two alerts, one of them past the 90 days, and the date of a monitor's latest alert. */
  const alerted = async (team = "lab") => {
    await srv.stores.alerts.record(team, alert("new", "2026-12-22T10:00:00.000Z"));
    await srv.stores.alerts.record(team, alert("old", "2026-06-01T10:00:00.000Z"));
    await srv.stores.alerts.recordLastAlert(team, "m", "2026-12-22T10:00:00.000Z");
  };
  /** What is left of a team's alerts and dates; reading it deletes it. */
  const left = (team = "lab") => srv.stores.alerts.deleteAll(team);

  it("deletes the team's whole alert history and the dates of its latest alerts, and no other team's", async () => {
    await alerted();
    await alerted("acme");
    assert.equal((await del()).status, 204);
    assert.equal(await left(), 0);
    assert.equal(await left("acme"), 3);
  });

  it("deletes alerts recorded while the delete runs, up to the tombstone", async () => {
    const teams = srv.stores.teams;
    const real = teams.deleteTeam.bind(teams);
    teams.deleteTeam = async (...args) => {
      await alerted();
      return real(...args);
    };
    assert.equal((await del()).status, 204);
    assert.equal(await left(), 0);
  });

  it("keeps the alerts of a team whose delete is refused, also at the last moment", async () => {
    await alerted();
    srv.seedMonitors("lab", [monitor]);
    assert.equal((await del()).status, 409);
    srv.seedMonitors("lab", []);
    const teams = srv.stores.teams;
    const real = teams.deleteTeam.bind(teams);
    teams.deleteTeam = async (...args) => {
      subscribe("active", "active");
      return real(...args);
    };
    assert.equal((await del()).status, 409);
    assert.equal(await left(), 3);
  });

  it("finishes on a retry when deleting the alerts failed after the tombstone", async () => {
    await alerted();
    const made = await call("POST", "/v1/teams/lab/tokens", "/v1/teams/{team}/tokens", { body: { name: "ci" } });
    const alerts = srv.stores.alerts;
    const real = alerts.deleteAll.bind(alerts);
    alerts.deleteAll = async () => {
      throw new Error("fake DynamoDB: throttled");
    };
    assert.equal((await del()).status, 500);
    assert.ok(deleted());
    assert.equal((await call("GET", "/v1/teams/lab/alerts", "/v1/teams/{team}/alerts")).status, 404);
    assert.equal((await call("GET", "/v1/me", "/v1/me", { token: made.body.token })).status, 401);
    alerts.deleteAll = real;
    assert.equal((await del()).status, 204);
    assert.equal(await left(), 0);
    assert.deepEqual(await srv.stores.tokens.listTokens("lab"), []);
    assert.equal((await del()).status, 404);
  });

  it("refuses a malformed body, writing nothing", async () => {
    subscribe("active", "active");
    for (const o of [{ body: { cancel_subscription: "true" } }, { body: { cancel: true } }, { raw: "{" }]) {
      assert.equal((await call("DELETE", "/v1/teams/lab", TEAM, o)).status, 422);
    }
    assert.equal(stripe.calls.length, 0);
    assert.ok(!deleted());
  });

  it("cancels nothing when a monitor arrives after Stripe was asked", async () => {
    subscribe("active", "active");
    after("listSubscriptions", () => srv.seedMonitors("lab", [monitor]));
    const r = await del(CANCEL);
    assert.deepEqual([r.status, code(r)], [409, "team_not_empty"]);
    assert.equal(stripe.count("cancelSubscription"), 0);
    assert.equal(inStripe(), "active");
  });

  it("cancels nothing when the caller stops being an owner after Stripe was asked", async () => {
    subscribe("active", "active");
    after("listSubscriptions", () => {
      srv.stores.teams.teams.get("lab")!.roles![`user:${USERS.dev.id}`].role = "member";
    });
    assert.equal((await del(CANCEL)).status, 403);
    assert.equal(stripe.count("cancelSubscription"), 0);
  });

  it("answers 500, not a 409, when a monitor arrives after the cancel, and the retry cancels nothing again", async () => {
    subscribe("active", "active");
    after("cancelSubscription", () => srv.seedMonitors("lab", [monitor]));
    assert.equal((await del(CANCEL)).status, 500);
    assert.equal(inStripe(), "canceled");
    assert.ok(!deleted());
    assert.equal(code(await del(CANCEL)), "team_not_empty");
    srv.seedMonitors("lab", []);
    assert.equal((await del()).status, 204);
    assert.equal(stripe.count("cancelSubscription"), 1);
  });

  for (const lost of [false, true]) {
    it(`finishes on a retry after a cancel ${lost ? "whose answer was lost" : "that failed"}`, async () => {
      subscribe("unpaid", "unpaid");
      if (lost) after("cancelSubscription", () => assert.fail("fake stripe: connection reset"));
      else stripe.fail("cancelSubscription");
      assert.equal((await del(CANCEL)).status, 500);
      assert.ok(!deleted());
      assert.equal((await del(CANCEL)).status, 204);
      assert.equal(inStripe(), "canceled");
      assert.equal(stripe.refunds.size, 0);
    });
  }

  it("asks Stripe again when the billing record moves before the tombstone, an unpaid owner included", async () => {
    const teams = srv.stores.teams;
    const real = teams.deleteTeam.bind(teams);
    let calls = 0;
    teams.deleteTeam = async (...args) => {
      if (!calls++) subscribe("unpaid", "unpaid");
      return real(...args);
    };
    const r = await del();
    assert.deepEqual([r.status, code(r)], [409, "subscription_active"]);
    assert.equal(calls, 1);
    assert.equal(inStripe(), "unpaid");
  });

  it("asks Stripe again after a cancel, also one that moves no billing record", async () => {
    // Made by hand for the customer, so nothing here records either of them.
    srv.stores.teams.billing.set("lab", { ...emptyBilling("lab"), customerId: "cus_1", version: 1 });
    stripe.addSubscription({ id: "sub_1", status: "active", customer: "cus_1" });
    after("cancelSubscription", () => {
      stripe.addSubscription({ id: "sub_late", status: "unpaid", customer: "cus_1" });
    });
    assert.equal((await del(CANCEL)).status, 204);
    assert.deepEqual(["sub_1", "sub_late"].map((id) => inStripe(id)), ["canceled", "canceled"]);
  });

  it("asks Stripe again after running a queued cancel", async () => {
    subscribe("canceled", "canceled");
    stripe.addSubscription({ id: "sub_old", status: "unpaid", team: "lab", customer: "cus_1" });
    srv.stores.teams.billing.set("lab", {
      ...(await billing()),
      pendingActions: [{ kind: "cancel_subscription", subscriptionId: "sub_old" }],
    });
    after("cancelSubscription", () => {
      stripe.addSubscription({ id: "sub_late", status: "unpaid", team: "lab", customer: "cus_1" });
    });
    assert.equal(code(await del()), "subscription_active");
    assert.deepEqual(["sub_old", "sub_late"].map((id) => inStripe(id)), ["canceled", "unpaid"]);
    assert.ok(!deleted());
  });

  it("runs no queued cancel while another subscription still needs the owner's word", async () => {
    subscribe("unpaid", "unpaid");
    stripe.addSubscription({ id: "sub_old", status: "unpaid", team: "lab", customer: "cus_1" });
    srv.stores.teams.billing.set("lab", {
      ...(await billing()),
      pendingActions: [{ kind: "cancel_subscription", subscriptionId: "sub_old" }],
    });
    assert.equal(code(await del()), "subscription_active");
    assert.equal(stripe.count("cancelSubscription"), 0);
    assert.equal((await del(CANCEL)).status, 204);
    assert.deepEqual(["sub_1", "sub_old"].map((id) => inStripe(id)), ["canceled", "canceled"]);
    assert.equal(stripe.refunds.size, 0);
  });

  it("outlasts a change to the team after a cancel, a late one and a queued one", async () => {
    // Each takes a pass of its own: with no recorded owner, a cancel syncs nothing, so the queue is still to run.
    stripe.addSubscription({ id: "sub_1", status: "active", customer: "cus_1" });
    stripe.addSubscription({ id: "sub_old", status: "unpaid", team: "lab", customer: "cus_1" });
    srv.stores.teams.billing.set("lab", {
      ...emptyBilling("lab"),
      customerId: "cus_1",
      version: 1,
      pendingActions: [{ kind: "cancel_subscription", subscriptionId: "sub_old" }],
    });
    after("cancelSubscription", () => {
      stripe.addSubscription({ id: "sub_late", status: "unpaid", customer: "cus_1" });
    });
    const teams = srv.stores.teams;
    const real = teams.deleteTeam.bind(teams);
    let calls = 0;
    teams.deleteTeam = async (...args) => (calls++ ? real(...args) : "conflict");
    assert.equal((await del(CANCEL)).status, 204);
    assert.equal(calls, 2);
    assert.equal(stripe.count("cancelSubscription"), 3);
    assert.ok(deleted());
  });

  for (const [name, status, change] of [
    ["a monitor arrives", 409, () => srv.seedMonitors("lab", [monitor])],
    [
      "Stripe stops answering",
      503,
      () => {
        stripe.listSubscriptions = async () => {
          throw new Error("down");
        };
      },
    ],
  ] as [string, number, () => unknown][]) {
    it(`keeps a cancel owed from before, and answers ${status}, when ${name} right after it`, async () => {
      subscribe("canceled", "canceled");
      stripe.addSubscription({ id: "sub_old", status: "unpaid", team: "lab", customer: "cus_1" });
      srv.stores.teams.billing.set("lab", {
        ...(await billing()),
        pendingActions: [{ kind: "cancel_subscription", subscriptionId: "sub_old" }],
      });
      after("cancelSubscription", change);
      assert.equal((await del()).status, status);
      assert.equal(inStripe("sub_old"), "canceled");
      assert.ok(!deleted());
    });
  }
});
