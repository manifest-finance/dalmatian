// DELETE /v1/me: a person closes their account. Every refusal comes before any write; Stripe is
// canceled before the tombstone; alert history, feedback and the billing email go; memberships elsewhere are left; the
// sign-in identity goes last, and a retry after a failure partway finishes the job. Against the production app with
// the fake Stripe and a fake identity directory.
import assert from "node:assert/strict";
import { userPrincipal } from "../../src/auth/verifier.js";
import type { IdentityDirectory } from "../../src/auth/workos-users.js";
import { StripeError } from "../../src/billing/stripe.js";
import { createBillingSync } from "../../src/billing/webhook.js";
import { assertMatchesContract } from "../../src/contract/openapi.js";
import { emptyBilling, isLive, type SubscriptionStatus } from "../../src/domain/billing.js";
import type { FeedbackRecord } from "../../src/domain/feedback.js";
import { personalSlug, personalTeam } from "../../src/domain/personal.js";
import { silentLogger } from "../../src/log.js";
import { FakeStripe } from "../support/fake-stripe.js";
import { startTestServer, USERS, type TestServer } from "../support/server.js";

class FakeDirectory implements IdentityDirectory {
  readonly deleted: string[] = [];
  failures = 0;
  /** Called on each deleteUser before it succeeds or fails, for ordering checks. */
  onDelete: () => void = () => {};
  /** Set to make hasUser() fail, as a missing SSM parameter does. */
  notReady = false;
  /** Set to have no users, as a key for another environment finds. */
  empty = false;
  async hasUser(userId: string) {
    if (this.notReady) throw new Error("fake WorkOS: no key");
    return !this.empty && !this.deleted.includes(userId);
  }
  async deleteUser(userId: string) {
    this.onDelete();
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error("fake WorkOS: 500");
    }
    this.deleted.push(userId);
  }
}

const ME = "/v1/me";

describe("DELETE /v1/me (account deletion)", () => {
  let clock: number;
  let stripe: FakeStripe;
  let directory: FakeDirectory;
  let srv: TestServer;
  beforeEach(async () => {
    clock = Date.parse("2026-12-22T18:00:00Z");
    stripe = new FakeStripe();
    stripe.clock = () => clock;
    directory = new FakeDirectory();
    srv = await startTestServer({
      now: () => clock,
      billing: { stripe, returnUrl: "https://lookout.test/billing/return" },
      directory,
    });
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
  const close = (user: { id: string; token: string }, extra: Record<string, unknown> = {}) =>
    call("DELETE", ME, ME, { token: user.token, body: { confirm: personalSlug(user.id), ...extra } });

  const storePersonal = async (user: { id: string }) => {
    const slug = personalSlug(user.id);
    assert.equal(await srv.stores.teams.createPersonalTeam(personalTeam(user.id), userPrincipal(user.id)), "created");
    return slug;
  };
  const feedback = (team: string, submittedBy: string, id: string): FeedbackRecord => ({
    id,
    team,
    type: "feedback",
    message: "hello",
    context: {},
    submittedBy,
    email: "",
    createdAt: clock,
  });
  const alert = (id: string) => ({
    id,
    monitor: "m",
    severity: "INFO" as const,
    at: "2026-12-21T10:00:00.000Z",
    network: "ethereum_mainnet",
    tx_hash: "0x" + "a".repeat(64),
    summary: "s",
  });
  /** A live pro subscription owning the team, as a completed upgrade leaves it. */
  const subscribe = (slug: string, id = "sub_1") => {
    stripe.addSubscription({ id, status: "active", team: slug, customer: "cus_1" });
    srv.stores.teams.billing.set(slug, {
      ...emptyBilling(slug),
      customerId: "cus_1",
      ownerSubscriptionId: id,
      ownerStatus: "active",
      plan: "pro",
      basePlan: "personal",
      baseLimit: 10,
      billingEmail: "payer@example.com",
      version: 3,
    });
  };

  it("answers 503, writing nothing, when the deployment cannot delete identities", async () => {
    await srv.close();
    srv = await startTestServer({ now: () => clock });
    const slug = await storePersonal(USERS.solo);
    const r = await close(USERS.solo);
    assert.equal(r.status, 503);
    assert.equal(r.body.error.code, "internal");
    assert.ok(await srv.stores.teams.getTeam(slug, [userPrincipal(USERS.solo.id)]));
  });

  it("answers 503, writing nothing and calling no Stripe method, when the WorkOS key cannot be read", async () => {
    const slug = await storePersonal(USERS.solo);
    subscribe(slug);
    directory.notReady = true;
    const r = await close(USERS.solo, { cancel_subscription: true });
    assert.equal(r.status, 503);
    assert.equal(stripe.calls.length, 0);
    assert.ok(await srv.stores.teams.getTeam(slug, [userPrincipal(USERS.solo.id)]));
  });

  for (const stored of [true, false]) {
    it(`answers 503, writing nothing, when WorkOS has no such user (${stored ? "a" : "no"} stored team)`, async () => {
      const slug = personalSlug(USERS.solo.id);
      if (stored) {
        await storePersonal(USERS.solo);
        subscribe(slug);
      }
      await srv.stores.feedback.submitGap(feedback(slug, USERS.solo.id, "gap"));
      directory.empty = true;
      const r = await close(USERS.solo, { cancel_subscription: true });
      assert.equal(r.status, 503);
      assert.equal(stripe.calls.length, 0);
      assert.equal(srv.stores.feedback.submissions.length, 1);
      assert.ok(!srv.stores.teams.deleted.has(slug));
      directory.empty = false;
      assert.equal((await close(USERS.solo, { cancel_subscription: true })).status, 204);
    });
  }

  it("answers 503 for a person WorkOS does not have who still belongs to a team, even with a deleted personal team", async () => {
    await storePersonal(USERS.solo);
    directory.failures = 1;
    assert.equal((await close(USERS.solo)).status, 500);
    await srv.stores.teams.addMember("acme", userPrincipal(USERS.solo.id));
    directory.empty = true;
    assert.equal((await close(USERS.solo)).status, 503);
    assert.ok(srv.team("acme").members.includes(userPrincipal(USERS.solo.id)));
  });

  it("answers 204 again when the same request is repeated after the account is gone", async () => {
    await storePersonal(USERS.solo);
    assert.equal((await close(USERS.solo)).status, 204);
    assert.equal((await close(USERS.solo)).status, 204);
    assert.deepEqual(directory.deleted, [USERS.solo.id]);
  });

  it("refuses a team token and a malformed body", async () => {
    const tok = await call("POST", "/v1/teams/acme/tokens", "/v1/teams/{team}/tokens", { body: { name: "ci" } });
    const r = await call("DELETE", ME, ME, { token: tok.body.token, body: { confirm: "x" } });
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, "validation_failed");
    for (const body of [{ confirm: personalSlug(USERS.solo.id), extra: 1 }, { confirm: 1 }, { cancel_subscription: "yes" }]) {
      const bad = await call("DELETE", ME, ME, { token: USERS.solo.token, body });
      assert.equal(bad.status, 422, JSON.stringify(body));
    }
    assert.deepEqual(directory.deleted, []);
  });

  it("refuses with confirmation_required unless confirm is the person's personal team slug", async () => {
    const slug = await storePersonal(USERS.solo);
    for (const body of [undefined, {}, { confirm: "" }, { confirm: personalSlug(USERS.dev.id) }]) {
      const r = await call("DELETE", ME, ME, { token: USERS.solo.token, body });
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.body.error.code, "confirmation_required");
      assert.ok(r.body.error.message.includes(slug));
    }
    assert.ok(await srv.stores.teams.getTeam(slug, [userPrincipal(USERS.solo.id)]));
    assert.deepEqual(directory.deleted, []);
  });

  it("refuses the last owner of a shared team that has other members, naming the team", async () => {
    assert.equal((await call("POST", "/v1/teams", "/v1/teams", { body: { name: "Harbor" } })).status, 201);
    const inv = await call("POST", "/v1/teams/harbor/invites", "/v1/teams/{team}/invites", { body: { role: "member" } });
    const joined = await call("POST", "/v1/invites/accept", "/v1/invites/accept", {
      token: USERS.solo.token,
      body: { code: inv.body.code },
    });
    assert.equal(joined.status, 200);
    const r = await close(USERS.dev);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, "last_owner");
    assert.deepEqual(r.body.error.details.teams, ["harbor"]);
    // acme has another owner (ops), so it is not named; nothing was written.
    assert.ok(srv.team("harbor"));
    assert.ok(srv.team("acme").members.includes(userPrincipal(USERS.dev.id)));
    assert.deepEqual(directory.deleted, []);
  });

  it("refuses team_not_empty while a team it would delete has monitors", async () => {
    const slug = await storePersonal(USERS.solo);
    srv.seedMonitors(slug, [{ name: "m", network: "ethereum_mainnet", address: "0x" + "1".repeat(40), events: [] }]);
    const r = await close(USERS.solo);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, "team_not_empty");
    assert.deepEqual(r.body.error.details.teams, [slug]);
    assert.match(r.body.error.message, /monitor\(s\); prune them first/);
    assert.deepEqual(directory.deleted, []);
  });

  it("refuses subscription_active without cancel_subscription, writing nothing to Stripe", async () => {
    const slug = await storePersonal(USERS.solo);
    subscribe(slug);
    const r = await close(USERS.solo);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, "subscription_active");
    assert.deepEqual(r.body.error.details.teams, [slug]);
    assert.match(r.body.error.message, /no refund/);
    assert.deepEqual(
      stripe.calls.map((c) => c.method),
      ["listSubscriptions"],
    );
    assert.equal(stripe.subscriptions.get("sub_1")!.status, "active");
  });

  for (const extra of [{}, { cancel_subscription: true }]) {
    it(`refuses team_not_empty while an upgrade is in progress (${JSON.stringify(extra)}), writing nothing`, async () => {
      const slug = await storePersonal(USERS.solo);
      const up = await call("POST", `/v1/teams/${slug}/upgrade`, "/v1/teams/{team}/upgrade", {
        token: USERS.solo.token,
        body: { plan: "pro" },
      });
      assert.equal(up.status, 201);
      await srv.seedAlerts(slug, [alert("a1")]);
      const before = await srv.stores.billing.get(slug);
      const calls = stripe.calls.length;
      const r = await close(USERS.solo, extra);
      assert.equal(r.status, 409);
      assert.equal(r.body.error.code, "team_not_empty");
      assert.deepEqual(r.body.error.details.teams, [slug]);
      assert.match(r.body.error.message, /an upgrade is in progress/);
      assert.equal(stripe.calls.length, calls);
      assert.deepEqual(await srv.stores.billing.get(slug), before);
      assert.equal((await srv.stores.alerts.list(slug, { limit: 10 })).length, 1);
      assert.ok(!srv.stores.teams.deleted.has(slug));
      assert.deepEqual(directory.deleted, []);
    });
  }

  /** The same record with another recorded status and another status in Stripe. */
  const statuses = (slug: string, recorded: SubscriptionStatus | null, inStripe: string, id = "sub_1") => {
    subscribe(slug, id);
    stripe.subscriptions.get(id)!.status = inStripe;
    srv.stores.teams.billing.set(slug, { ...srv.stores.teams.billing.get(slug)!, ownerStatus: recorded });
  };
  const cases: [SubscriptionStatus, string][] = [
    ["unpaid", "unpaid"],
    ["paused", "paused"],
    ["incomplete", "incomplete"],
    ["past_due", "past_due"],
    ["unpaid", "active"],
    ["canceled", "active"],
    ["active", "unpaid"],
  ];
  for (const [recorded, inStripe] of cases) {
    it(`ends a subscription that is ${inStripe} in Stripe and recorded ${recorded}, only when told to`, async () => {
      const slug = await storePersonal(USERS.solo);
      statuses(slug, recorded, inStripe);
      await srv.seedAlerts(slug, [alert("a1")]);
      const before = await srv.stores.billing.get(slug);
      for (const extra of [{}, { cancel_subscription: false }]) {
        const refused = await close(USERS.solo, extra);
        assert.equal(refused.status, 409);
        assert.equal(refused.body.error.code, "subscription_active");
        assert.deepEqual(refused.body.error.details.teams, [slug]);
      }
      assert.equal(stripe.subscriptions.get("sub_1")!.status, inStripe);
      assert.deepEqual(await srv.stores.billing.get(slug), before);
      assert.equal((await srv.stores.alerts.list(slug, { limit: 10 })).length, 1);

      assert.equal((await close(USERS.solo, { cancel_subscription: true })).status, 204);
      assert.equal(stripe.subscriptions.get("sub_1")!.status, "canceled");
      assert.equal(stripe.count("cancelSubscription"), 1);
      assert.equal(stripe.refunds.size, 0);
      assert.equal((await srv.stores.billing.get(slug)).ownerStatus, "canceled");
      assert.ok(srv.stores.teams.deleted.has(slug));
    });
  }

  for (const [recorded, inStripe] of [
    ["active", "canceled"],
    ["incomplete", "incomplete_expired"],
    ["canceled", "canceled"],
  ] as [SubscriptionStatus, string][]) {
    it(`asks for nothing when Stripe reports ${inStripe} (recorded ${recorded})`, async () => {
      const slug = await storePersonal(USERS.solo);
      statuses(slug, recorded, inStripe);
      assert.equal((await close(USERS.solo)).status, 204);
      assert.equal(stripe.count("cancelSubscription"), 0);
      assert.ok(srv.stores.teams.deleted.has(slug));
      assert.equal(isLive((await srv.stores.billing.get(slug)).ownerStatus), false);
    });
  }

  it("ends a paid subscription of a customer with no recorded owner, only when told to", async () => {
    // Paid, but no sync has recorded it: only the customer ties the subscription to the team.
    const slug = await storePersonal(USERS.solo);
    srv.stores.teams.billing.set(slug, { ...emptyBilling(slug), customerId: "cus_1", version: 1 });
    stripe.addSubscription({ id: "sub_new", status: "active", team: slug, customer: "cus_1", latestInvoice: "in_new" });
    stripe.addInvoice("in_new", "pi_new", 9900);
    stripe.addSession({ id: "cs_new", subscription: "sub_new", invoice: "in_new", customer: "cus_1" });
    const refused = await close(USERS.solo);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, "subscription_active");
    assert.deepEqual(refused.body.error.details.teams, [slug]);
    assert.equal(stripe.subscriptions.get("sub_new")!.status, "active");
    assert.ok(!srv.stores.teams.deleted.has(slug));

    assert.equal((await close(USERS.solo, { cancel_subscription: true })).status, 204);
    assert.equal(stripe.subscriptions.get("sub_new")!.status, "canceled");
    assert.equal(stripe.count("cancelSubscription"), 1);
    assert.equal(stripe.refunds.size, 0);
    assert.ok(srv.stores.teams.deleted.has(slug));
    assert.deepEqual(directory.deleted, [USERS.solo.id]);
  });

  it("ends every subscription of the team's customer, the ones no record names too", async () => {
    const slug = await storePersonal(USERS.solo);
    statuses(slug, "canceled", "canceled");
    stripe.addSubscription({ id: "sub_unpaid", status: "unpaid", team: slug, customer: "cus_1" });
    stripe.addSubscription({ id: "sub_by_hand", status: "active", customer: "cus_1" });
    // A subscription that names another team is that team's, whoever pays for it.
    stripe.addSubscription({ id: "sub_other_team", status: "active", team: "acme", customer: "cus_1" });
    assert.equal((await close(USERS.solo)).body.error.code, "subscription_active");
    assert.equal((await close(USERS.solo, { cancel_subscription: true })).status, 204);
    const status = (id: string) => stripe.subscriptions.get(id)!.status;
    assert.deepEqual(["sub_unpaid", "sub_by_hand", "sub_other_team"].map(status), ["canceled", "canceled", "active"]);
  });

  it("refunds a second payment no webhook has reported yet, as its sync does, and not the plan's own", async () => {
    const slug = await storePersonal(USERS.solo);
    subscribe(slug);
    stripe.addSubscription({ id: "sub_dup", status: "active", team: slug, customer: "cus_1", latestInvoice: "in_dup" });
    stripe.addInvoice("in_dup", "pi_dup", 9900);
    stripe.addSession({ id: "cs_dup", subscription: "sub_dup", invoice: "in_dup", customer: "cus_1" });
    assert.equal((await close(USERS.solo, { cancel_subscription: true })).status, 204);
    assert.equal(stripe.subscriptions.get("sub_1")!.status, "canceled");
    assert.equal(stripe.subscriptions.get("sub_dup")!.status, "canceled");
    assert.deepEqual(
      [...stripe.refunds.values()].map((r) => [r.payment_intent, r.amount]),
      [["pi_dup", 9900]],
    );
  });

  // A duplicate's payment was refunded by hand, without the metadata the cleanup finds its refunds by, so Stripe
  // refuses the cleanup's own refund every time.
  for (const [state, queued, answers] of [
    ["canceled", false, [204]],
    ["active", false, [500, 204]],
    ["canceled", true, [500, 500, 500]],
  ] as [string, boolean, number[]][]) {
    it(`answers ${answers.join(", ")} after a refund made by hand (duplicate ${state}, ${queued ? "an" : "no"} expiry queued)`, async () => {
      const slug = await storePersonal(USERS.solo);
      const billing = srv.stores.billing;
      const attempt = "upg_aaaaaaaaaaaaaaaa";
      const reserved = { id: attempt, team: slug, plan: "pro", request: {}, reservedAt: clock, createdBy: USERS.solo.id };
      assert.equal(await billing.reserve(reserved, 0), "reserved");
      const fields = { sessionId: "cs_dup", subscriptionId: "sub_dup" };
      await billing.transitionAttempt(slug, attempt, "reserving", "processing", fields, clock);
      subscribe(slug);
      stripe.addSubscription({ id: "sub_dup", status: state, team: slug, customer: "cus_1", attemptId: attempt });
      stripe.addSession({ id: "cs_dup", subscription: "sub_dup", customer: "cus_1", metadata: { attempt_id: attempt } });
      const b = { ...(await billing.get(slug)), currentAttemptId: attempt };
      srv.stores.teams.billing.set(slug, b);
      const committed = await billing.commitSync(slug, {
        expectedVersion: b.version,
        now: clock,
        decision: {
          team: null,
          fences: [],
          billing: {
            ...b,
            pendingActions: queued ? [{ kind: "expire_session", attemptId: attempt, sessionId: "cs_dup" }] : [],
          },
          attempt: { id: attempt, from: "processing", to: "duplicate", fields: {} },
          cleanup: {
            subscriptionId: "sub_dup",
            team: slug,
            attemptId: attempt,
            invoiceId: "in_dup",
            paymentIntentId: "pi_dup",
            amount: 9900,
            canceled: state === "canceled",
            refundIds: [],
            refunded: false,
            state: "open",
            failures: 0,
            lastError: null,
            createdAt: clock,
            reopenedAt: null,
            version: 0,
          },
        },
      });
      assert.equal(committed, "committed");
      stripe.addRefund({ id: "re_hand", amount: 9900, status: "succeeded", payment_intent: "pi_dup" });
      stripe.createRefund = async () => {
        throw new StripeError(400, "charge_already_refunded", "fake stripe: already refunded");
      };
      const seen: number[] = [];
      while (seen.length < answers.length) seen.push((await close(USERS.solo, { cancel_subscription: true })).status);
      assert.deepEqual(seen, answers);
      const status = (id: string) => stripe.subscriptions.get(id)!.status;
      assert.deepEqual([status("sub_1"), status("sub_dup")], ["canceled", "canceled"]);
      assert.equal((await billing.getCleanup("sub_dup"))!.state, "open");
      assert.equal(stripe.refunds.size, 1);
      // The way out: the metadata on the refund, which the cleanup then counts.
      stripe.refunds.get("re_hand")!.metadata = { cleanup: "sub_dup" };
      assert.equal((await close(USERS.solo, { cancel_subscription: true })).status, 204);
    });
  }

  for (const method of ["listSubscriptions", "getSubscription"] as const) {
    it(`answers 503 with nothing written when Stripe cannot answer (${method})`, async () => {
      const slug = await storePersonal(USERS.solo);
      statuses(slug, "unpaid", "unpaid");
      // The recorded owner is not among the customer's subscriptions, so it is read by itself.
      if (method === "getSubscription") stripe.subscriptions.get("sub_1")!.customer = "cus_other";
      await srv.seedAlerts(slug, [alert("a1")]);
      const before = await srv.stores.billing.get(slug);
      stripe.fail(method);
      const r = await close(USERS.solo, { cancel_subscription: true });
      assert.equal(r.status, 503);
      assert.equal(stripe.count("cancelSubscription"), 0);
      assert.deepEqual(await srv.stores.billing.get(slug), before);
      assert.equal((await srv.stores.alerts.list(slug, { limit: 10 })).length, 1);
      assert.deepEqual(directory.deleted, []);
      assert.equal((await close(USERS.solo, { cancel_subscription: true })).status, 204);
      assert.equal(stripe.subscriptions.get("sub_1")!.status, "canceled");
    });
  }

  it("answers 503 with nothing written when Stripe has no such recorded subscription", async () => {
    const slug = await storePersonal(USERS.solo);
    statuses(slug, "unpaid", "unpaid");
    stripe.subscriptions.clear();
    const r = await close(USERS.solo, { cancel_subscription: true });
    assert.equal(r.status, 503);
    assert.ok(!srv.stores.teams.deleted.has(slug));
  });

  it("cancels nothing on a team someone has joined since the checks", async () => {
    const slug = await storePersonal(USERS.solo);
    subscribe(slug);
    const real = stripe.listSubscriptions.bind(stripe);
    stripe.listSubscriptions = async (customer) => {
      const subs = await real(customer);
      await srv.stores.teams.addMember(slug, userPrincipal(USERS.dev.id));
      return subs;
    };
    assert.equal((await close(USERS.solo, { cancel_subscription: true })).status, 500);
    assert.equal(stripe.subscriptions.get("sub_1")!.status, "active");
    assert.ok(!srv.stores.teams.deleted.has(slug));
  });

  it("cancels the subscription before the tombstone, then deletes everything the person alone had", async () => {
    const slug = await storePersonal(USERS.solo);
    subscribe(slug);
    // A shared team the person is the only member of goes too.
    assert.equal((await call("POST", "/v1/teams", "/v1/teams", { token: USERS.solo.token, body: { name: "Lab" } })).status, 201);
    const tok = await call("POST", `/v1/teams/${slug}/tokens`, "/v1/teams/{team}/tokens", {
      token: USERS.solo.token,
      body: { name: "agent" },
    });
    assert.equal(tok.status, 201);
    await srv.seedAlerts(slug, [alert("a1"), alert("a2")]);
    await srv.stores.feedback.submit(feedback(slug, USERS.solo.id, "f1"), 20);
    await srv.stores.feedback.submit(feedback(slug, `token:${tok.body.id}`, "f2"), 20);
    await srv.stores.feedback.submit(feedback("lab", USERS.solo.id, "f3"), 20);

    const teams = srv.stores.teams;
    const real = teams.deleteTeam.bind(teams);
    const order: string[] = [];
    teams.deleteTeam = async (s, revision, billingVersion, actor, opts) => {
      order.push(`delete ${s} (sub_1 ${stripe.subscriptions.get("sub_1")!.status})`);
      assert.deepEqual(opts, { forget: true, onlyMember: userPrincipal(USERS.solo.id) });
      return real(s, revision, billingVersion, actor, opts);
    };
    directory.onDelete = () => order.push("identity");

    const r = await close(USERS.solo, { cancel_subscription: true });
    assert.equal(r.status, 204);
    assert.equal(stripe.count("cancelSubscription"), 1);
    assert.deepEqual(order.sort(), [`delete lab (sub_1 canceled)`, `delete ${slug} (sub_1 canceled)`, "identity"].sort());
    assert.equal(order.at(-1), "identity");

    assert.ok(teams.deleted.has(slug) && teams.deleted.has("lab"));
    assert.deepEqual(await srv.stores.alerts.list(slug, { limit: 10 }), []);
    assert.deepEqual(srv.stores.feedback.submissions, []);
    const billing = await srv.stores.billing.get(slug);
    assert.equal(billing.billingEmail, null);
    assert.equal(billing.customerId, "cus_1");
    assert.equal(billing.ownerStatus, "canceled");
    assert.equal((await srv.stores.tokens.listTokens(slug)).length, 0);
    assert.deepEqual(directory.deleted, [USERS.solo.id]);
  });

  it("leaves a shared team owned by someone else, deleting only the person's own feedback there", async () => {
    // ops is a member of acme, which dev also owns.
    await srv.stores.feedback.submit(feedback("acme", USERS.ops.id, "mine"), 20);
    await srv.stores.feedback.submit(feedback("acme", USERS.dev.id, "theirs"), 20);
    const r = await close(USERS.ops);
    assert.equal(r.status, 204);
    assert.ok(!srv.team("acme").members.includes(userPrincipal(USERS.ops.id)));
    assert.ok(srv.team("acme").members.includes(userPrincipal(USERS.dev.id)));
    assert.deepEqual(
      srv.stores.feedback.submissions.map((s) => s.id),
      ["theirs"],
    );
    assert.ok(!srv.stores.teams.deleted.has("acme"));
    assert.deepEqual(directory.deleted, [USERS.ops.id]);
  });

  for (const [status, kept] of [
    ["canceled", false],
    ["incomplete_expired", false],
    [null, false],
    ["active", true],
    ["unpaid", true],
  ] as [SubscriptionStatus | null, boolean][]) {
    it(`${kept ? "keeps" : "deletes"} the billing email of a team left when its subscription is ${status}`, async () => {
      // ops leaves acme, which dev also owns.
      subscribe("acme");
      const b = srv.stores.teams.billing.get("acme")!;
      srv.stores.teams.billing.set("acme", {
        ...b,
        ownerStatus: status,
        ...(status === null ? { ownerSubscriptionId: null } : {}),
      });
      assert.equal((await close(USERS.ops)).status, 204);
      const after = await srv.stores.billing.get("acme");
      assert.equal(after.billingEmail, kept ? "payer@example.com" : null);
      assert.deepEqual([after.customerId, after.plan], ["cus_1", "pro"]);
    });
  }

  it("deletes a departed payer's email once the subscription they pay for ends, and no late webhook restores it", async () => {
    subscribe("acme");
    stripe.addSession({ id: "cs_1", subscription: "sub_1", customer: "cus_1" });
    assert.equal((await close(USERS.ops)).status, 204);
    const sync = createBillingSync({ store: srv.stores.billing, logger: silentLogger, now: () => clock });
    await sync.syncFlow(stripe, "acme", "sub_1");
    assert.equal((await srv.stores.billing.get("acme")).billingEmail, "payer@example.com");
    stripe.subscriptions.get("sub_1")!.status = "canceled";
    for (let i = 0; i < 2; i++) {
      await sync.syncFlow(stripe, "acme", "sub_1");
      assert.equal((await srv.stores.billing.get("acme")).billingEmail, null);
    }
  });

  it("finishes on a retry after the identity deletion fails", async () => {
    const slug = await storePersonal(USERS.solo);
    await srv.seedAlerts(slug, [alert("a1")]);
    directory.failures = 1;
    const first = await close(USERS.solo);
    assert.equal(first.status, 500);
    assert.ok(srv.stores.teams.deleted.has(slug));
    assert.deepEqual(directory.deleted, []);
    // The person can still sign in, and the same request finishes.
    const again = await close(USERS.solo);
    assert.equal(again.status, 204);
    assert.deepEqual(directory.deleted, [USERS.solo.id]);
  });

  /** A superseded unpaid subscription whose cancel a takeover queued (pendingActions) and has not run yet. */
  const queueCancel = (slug: string, id = "sub_old") => {
    stripe.addSubscription({ id, status: "unpaid", team: slug, customer: "cus_1" });
    srv.stores.teams.billing.set(slug, {
      ...emptyBilling(slug),
      customerId: "cus_1",
      pendingActions: [{ kind: "cancel_subscription", subscriptionId: id }],
      version: 5,
    });
  };

  it("runs a team's queued cancel before deleting it, then completes", async () => {
    const slug = await storePersonal(USERS.solo);
    queueCancel(slug);
    assert.equal((await close(USERS.solo)).body.error.code, "subscription_active");
    const r = await close(USERS.solo, { cancel_subscription: true });
    assert.equal(r.status, 204);
    assert.equal(stripe.subscriptions.get("sub_old")!.status, "canceled");
    assert.deepEqual((await srv.stores.billing.get(slug)).pendingActions, []);
    assert.ok(srv.stores.teams.deleted.has(slug));
    assert.deepEqual(directory.deleted, [USERS.solo.id]);
  });

  it("answers 500 with nothing deleted when a queued cancel fails, and the retry completes", async () => {
    const slug = await storePersonal(USERS.solo);
    queueCancel(slug);
    await srv.seedAlerts(slug, [alert("a1")]);
    stripe.fail("cancelSubscription");
    const first = await close(USERS.solo, { cancel_subscription: true });
    assert.equal(first.status, 500);
    assert.equal(stripe.subscriptions.get("sub_old")!.status, "unpaid");
    assert.equal((await srv.stores.billing.get(slug)).pendingActions.length, 1);
    assert.ok(!srv.stores.teams.deleted.has(slug));
    assert.equal((await srv.stores.alerts.list(slug, { limit: 10 })).length, 1);
    assert.deepEqual(directory.deleted, []);

    const again = await close(USERS.solo, { cancel_subscription: true });
    assert.equal(again.status, 204);
    assert.equal(stripe.subscriptions.get("sub_old")!.status, "canceled");
    assert.deepEqual((await srv.stores.billing.get(slug)).pendingActions, []);
    assert.ok(srv.stores.teams.deleted.has(slug));
    assert.deepEqual(directory.deleted, [USERS.solo.id]);
  });

  it("runs queued Stripe actions before any history goes: a failed one leaves all of it, and the retry completes", async () => {
    // An expiry, not a cancel: a subscription queued for cancelling is ended with the customer's others, before the queue.
    const slug = await storePersonal(USERS.solo);
    const attempt = "upg_aaaaaaaaaaaaaaaa";
    const reserved = { id: attempt, team: slug, plan: "pro", request: {}, reservedAt: clock, createdBy: USERS.solo.id };
    assert.equal(await srv.stores.billing.reserve(reserved, 0), "reserved");
    await srv.stores.billing.transitionAttempt(slug, attempt, "reserving", "pending", { sessionId: "cs_old" }, clock);
    stripe.addSession({ id: "cs_old", status: "open", payment_status: "unpaid", customer: "cus_1" });
    srv.stores.teams.billing.set(slug, {
      ...emptyBilling(slug),
      customerId: "cus_1",
      billingEmail: "payer@example.com",
      pendingActions: [{ kind: "expire_session", attemptId: attempt, sessionId: "cs_old" }],
      version: 5,
    });
    await srv.seedAlerts(slug, [alert("a1")]);
    await srv.stores.feedback.submitGap(feedback(slug, USERS.solo.id, "gap"));
    stripe.fail("getSession");
    assert.equal((await close(USERS.solo)).status, 500);
    assert.equal((await srv.stores.alerts.list(slug, { limit: 10 })).length, 1);
    assert.equal(srv.stores.feedback.submissions.length, 1);
    const billing = await srv.stores.billing.get(slug);
    assert.equal(billing.billingEmail, "payer@example.com");
    assert.equal(billing.pendingActions.length, 1);
    assert.ok(!srv.stores.teams.deleted.has(slug));

    assert.equal((await close(USERS.solo)).status, 204);
    assert.equal(stripe.sessions.get("cs_old")!.status, "expired");
    assert.deepEqual(await srv.stores.alerts.list(slug, { limit: 10 }), []);
    assert.deepEqual(srv.stores.feedback.submissions, []);
    assert.ok(srv.stores.teams.deleted.has(slug));
  });

  it("DELETE /v1/teams runs a queued cancel before the tombstone; a failed one is a 500 and the retry completes", async () => {
    assert.equal((await call("POST", "/v1/teams", "/v1/teams", { token: USERS.solo.token, body: { name: "Lab" } })).status, 201);
    queueCancel("lab");
    const del = () => call("DELETE", "/v1/teams/lab", "/v1/teams/{team}", { token: USERS.solo.token });
    stripe.fail("cancelSubscription");
    const first = await del();
    assert.equal(first.status, 500);
    assert.ok(!srv.stores.teams.deleted.has("lab"));
    assert.equal((await srv.stores.billing.get("lab")).pendingActions.length, 1);

    const again = await del();
    assert.equal(again.status, 204);
    assert.equal(stripe.subscriptions.get("sub_old")!.status, "canceled");
    assert.deepEqual((await srv.stores.billing.get("lab")).pendingActions, []);
    assert.ok(srv.stores.teams.deleted.has("lab"));
  });

  it("closes the account of a person whose personal team was never stored", async () => {
    await srv.stores.feedback.submitGap(feedback(personalSlug(USERS.solo.id), USERS.solo.id, "gap"));
    const r = await close(USERS.solo);
    assert.equal(r.status, 204);
    assert.deepEqual(srv.stores.feedback.submissions, []);
    assert.deepEqual(directory.deleted, [USERS.solo.id]);
  });

  /** Makes dev a second owner of solo's stored personal team, through the invite routes. */
  const shareWithDev = async (slug: string) => {
    const inv = await call("POST", `/v1/teams/${slug}/invites`, "/v1/teams/{team}/invites", {
      token: USERS.solo.token,
      body: { role: "owner" },
    });
    assert.equal(inv.status, 201);
    const joined = await call("POST", "/v1/invites/accept", "/v1/invites/accept", { body: { code: inv.body.code } });
    assert.equal(joined.status, 200);
  };

  for (const how of ["left it before closing", "left it in a first attempt that failed"]) {
    it(`leaves alone a personal team handed to another owner (${how})`, async () => {
      const slug = await storePersonal(USERS.solo);
      await shareWithDev(slug);
      const tok = await call("POST", `/v1/teams/${slug}/tokens`, "/v1/teams/{team}/tokens", { body: { name: "ci" } });
      assert.equal(tok.status, 201);
      await srv.seedAlerts(slug, [alert("a1")]);
      await srv.stores.feedback.submit(feedback(slug, USERS.dev.id, "devs"), 20);
      await srv.stores.feedback.submit(feedback(slug, USERS.solo.id, "solos"), 20);
      subscribe(slug);
      const solo = userPrincipal(USERS.solo.id);
      if (how === "left it before closing") {
        const dev = userPrincipal(USERS.dev.id);
        assert.equal(await srv.stores.teams.removeMember(slug, solo, { user: dev, principals: [dev] }), "removed");
      } else {
        // The first attempt leaves the team (dev owns it too), then fails at the identity.
        directory.failures = 1;
        assert.equal((await close(USERS.solo)).status, 500);
      }
      const r = await close(USERS.solo);
      assert.equal(r.status, 204);
      assert.ok(await srv.stores.teams.getTeam(slug, [userPrincipal(USERS.dev.id)]));
      assert.ok(!srv.stores.teams.deleted.has(slug));
      assert.equal((await srv.stores.alerts.list(slug, { limit: 10 })).length, 1);
      assert.deepEqual(
        srv.stores.feedback.submissions.map((s) => s.id),
        ["devs"],
      );
      assert.equal((await srv.stores.billing.get(slug)).billingEmail, "payer@example.com");
      assert.equal(stripe.subscriptions.get("sub_1")!.status, "active");
      assert.equal((await srv.stores.tokens.listTokens(slug)).length, 1);
      assert.deepEqual(directory.deleted, [USERS.solo.id]);
    });
  }

  it("answers 500, deleting nothing more, when someone joins a team between the checks and the delete", async () => {
    const slug = await storePersonal(USERS.solo);
    const inv = await call("POST", `/v1/teams/${slug}/invites`, "/v1/teams/{team}/invites", {
      token: USERS.solo.token,
      body: { role: "member" },
    });
    const billing = srv.stores.billing;
    const real = billing.clearBillingEmail.bind(billing);
    billing.clearBillingEmail = async (team) => {
      // dev accepts the invite just after the route checked the members.
      const joined = await call("POST", "/v1/invites/accept", "/v1/invites/accept", { body: { code: inv.body.code } });
      assert.equal(joined.status, 200);
      return real(team);
    };
    // Writes may already have happened (a Stripe cancel, another team's history), so not a 409 "nothing written".
    const r = await close(USERS.solo);
    assert.equal(r.status, 500);
    assert.ok(await srv.stores.teams.getTeam(slug, [userPrincipal(USERS.dev.id)]));
    assert.ok(!srv.stores.teams.deleted.has(slug));
    assert.deepEqual(directory.deleted, []);
    // A retry checks again, and now refuses before writing: dev belongs to the team.
    const again = await close(USERS.solo);
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, "last_owner");
  });

  it("deletes alerts recorded between the history and the tombstone, also when that takes a retry", async () => {
    const slug = await storePersonal(USERS.solo);
    const { teams, alerts, tokens } = srv.stores;
    const at = "2026-12-22T17:59:00.000Z";
    await alerts.recordLastAlert(slug, "m", at);
    const real = teams.deleteTeam.bind(teams);
    teams.deleteTeam = async (...args) => {
      await alerts.record(slug, alert("late"));
      await alerts.recordLastAlert(slug, "m", at);
      return real(...args);
    };
    const deleteAll = alerts.deleteAll.bind(alerts);
    let calls = 0;
    alerts.deleteAll = async (team) => {
      if (++calls === 2) throw new Error("fake DynamoDB: throttled");
      return deleteAll(team);
    };
    assert.equal((await close(USERS.solo)).status, 500);
    assert.ok(teams.deleted.has(slug));
    assert.equal((await alerts.list(slug, { limit: 10 })).length, 1);
    assert.equal((await close(USERS.solo)).status, 204);
    assert.deepEqual(await alerts.list(slug, { limit: 10 }), []);
    assert.equal((await alerts.summary(slug, ["m"], clock)).get("m")!.lastAlertAt, null);
    assert.deepEqual(await tokens.listTokens(slug), []);
  });

  it("does not delete a team someone joins just before the tombstone", async () => {
    const slug = await storePersonal(USERS.solo);
    const teams = srv.stores.teams;
    const real = teams.deleteTeam.bind(teams);
    teams.deleteTeam = async (...args) => {
      // After the route's last look at the members, before the store's own.
      await teams.addMember(slug, userPrincipal(USERS.dev.id));
      return real(...args);
    };
    const r = await close(USERS.solo);
    assert.equal(r.status, 500);
    assert.ok(await teams.getTeam(slug, [userPrincipal(USERS.dev.id)]));
    assert.ok(!teams.deleted.has(slug));
    assert.deepEqual(directory.deleted, []);
  });

  // Every write after the tombstone, failing once.
  for (const step of ["listTokens", "revokeToken", "clearDeletedTeam"] as const) {
    for (const which of ["personal", "shared"] as const) {
      it(`finishes the tokens, invites and members of a deleted ${which} team on a retry (${step} failed)`, async () => {
        const slug = await storePersonal(USERS.solo);
        if (which === "shared") {
          const made = await call("POST", "/v1/teams", "/v1/teams", { token: USERS.solo.token, body: { name: "Lab" } });
          assert.equal(made.status, 201);
        }
        const team = which === "shared" ? "lab" : slug;
        const token = USERS.solo.token;
        for (const name of ["ci", "agent"]) {
          const path = `/v1/teams/${team}/tokens`;
          assert.equal((await call("POST", path, "/v1/teams/{team}/tokens", { token, body: { name } })).status, 201);
        }
        const inv = await call("POST", `/v1/teams/${team}/invites`, "/v1/teams/{team}/invites", {
          token,
          body: { role: "member" },
        });
        assert.equal(inv.status, 201);
        const store = (step === "clearDeletedTeam" ? srv.stores.teams : srv.stores.tokens) as unknown as Record<
          string,
          (...args: unknown[]) => Promise<unknown>
        >;
        const real = store[step].bind(store);
        let failed = false;
        store[step] = async (...args) => {
          if (!failed && args[0] === team) {
            failed = true;
            throw new Error("fake DynamoDB: throttled");
          }
          return real(...args);
        };
        assert.equal((await close(USERS.solo)).status, 500);
        assert.ok(failed && srv.stores.teams.deleted.has(team));
        assert.deepEqual(directory.deleted, []);

        assert.equal((await close(USERS.solo)).status, 204);
        assert.deepEqual(await srv.stores.tokens.listTokens(team), []);
        assert.equal(srv.stores.teams.invites.size, 0);
        assert.deepEqual(await srv.stores.teams.deletedTeams(userPrincipal(USERS.solo.id)), []);
        assert.deepEqual(directory.deleted, [USERS.solo.id]);
      });
    }
  }

  it("finishes a personal team the membership index does not list, by its slug", async () => {
    const slug = await storePersonal(USERS.solo);
    const path = `/v1/teams/${slug}/tokens`;
    const made = await call("POST", path, "/v1/teams/{team}/tokens", { token: USERS.solo.token, body: { name: "ci" } });
    assert.equal(made.status, 201);
    const { teams, tokens } = srv.stores;
    const revoke = tokens.revokeToken.bind(tokens);
    tokens.revokeToken = async () => {
      throw new Error("fake DynamoDB: throttled");
    };
    const deleted = teams.deletedTeams.bind(teams);
    teams.deletedTeams = (_principal, slugs) => deleted("user:not-indexed-yet", slugs);
    assert.equal((await close(USERS.solo)).status, 500);
    tokens.revokeToken = revoke;
    assert.equal((await close(USERS.solo)).status, 204);
    assert.deepEqual(await tokens.listTokens(slug), []);
  });

  it("finishes a DELETE /v1/teams that failed after the tombstone when it is sent again", async () => {
    const token = USERS.solo.token;
    assert.equal((await call("POST", "/v1/teams", "/v1/teams", { token, body: { name: "Lab" } })).status, 201);
    const made = await call("POST", "/v1/teams/lab/tokens", "/v1/teams/{team}/tokens", { token, body: { name: "ci" } });
    assert.equal(made.status, 201);
    const tokens = srv.stores.tokens;
    const real = tokens.revokeToken.bind(tokens);
    tokens.revokeToken = async () => {
      throw new Error("fake DynamoDB: throttled");
    };
    const del = (who: string) => call("DELETE", "/v1/teams/lab", "/v1/teams/{team}", { token: who });
    assert.equal((await del(token)).status, 500);
    tokens.revokeToken = real;
    // To anyone else the team does not exist, and nor does it to its own token.
    assert.equal((await del(USERS.dev.token)).status, 404);
    assert.equal((await tokens.listTokens("lab")).length, 1);
    assert.equal((await del(token)).status, 204);
    assert.deepEqual(await tokens.listTokens("lab"), []);
    assert.equal((await del(token)).status, 404);
  });

  it("re-checks each team's members before deleting its history, keeping it when someone joined during earlier writes", async () => {
    const slug = await storePersonal(USERS.solo);
    assert.equal((await call("POST", "/v1/teams", "/v1/teams", { token: USERS.solo.token, body: { name: "Lab" } })).status, 201);
    const invites = new Map<string, string>();
    for (const team of [slug, "lab"]) {
      const inv = await call("POST", `/v1/teams/${team}/invites`, "/v1/teams/{team}/invites", {
        token: USERS.solo.token,
        body: { role: "member" },
      });
      invites.set(team, inv.body.code);
    }
    await srv.seedAlerts(slug, [alert("a1")]);
    await srv.seedAlerts("lab", [alert("a2")]);
    const alerts = srv.stores.alerts;
    const real = alerts.deleteAll.bind(alerts);
    let other = "";
    alerts.deleteAll = async (team) => {
      // While the first team's history goes, dev joins the other team, which the checks saw with one member.
      if (!other) {
        other = team === slug ? "lab" : slug;
        const joined = await call("POST", "/v1/invites/accept", "/v1/invites/accept", { body: { code: invites.get(other) } });
        assert.equal(joined.status, 200);
      }
      return real(team);
    };
    const r = await close(USERS.solo);
    assert.equal(r.status, 500);
    assert.equal((await srv.stores.alerts.list(other, { limit: 10 })).length, 1);
    assert.ok(!srv.stores.teams.deleted.has(other));
    assert.deepEqual(directory.deleted, []);
  });

  it("deletes a personal team the membership listing does not show yet", async () => {
    const slug = await storePersonal(USERS.solo);
    const tok = await call("POST", `/v1/teams/${slug}/tokens`, "/v1/teams/{team}/tokens", {
      token: USERS.solo.token,
      body: { name: "agent" },
    });
    assert.equal(tok.status, 201);
    subscribe(slug);
    await srv.seedAlerts(slug, [alert("a1")]);
    await srv.stores.feedback.submit(feedback(slug, `token:${tok.body.id}`, "f1"), 20);
    const teams = srv.stores.teams;
    const real = teams.listTeams.bind(teams);
    // The eventually consistent index has not caught up with the personal team stored seconds ago.
    teams.listTeams = async (principals) => (await real(principals)).filter((t) => t.slug !== slug);
    // The checks still see its subscription.
    const refused = await close(USERS.solo);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, "subscription_active");

    const r = await close(USERS.solo, { cancel_subscription: true });
    assert.equal(r.status, 204);
    assert.ok(teams.deleted.has(slug));
    assert.equal(stripe.subscriptions.get("sub_1")!.status, "canceled");
    assert.deepEqual(await srv.stores.alerts.list(slug, { limit: 10 }), []);
    assert.deepEqual(srv.stores.feedback.submissions, []);
    assert.equal((await srv.stores.billing.get(slug)).billingEmail, null);
    assert.equal((await srv.stores.tokens.listTokens(slug)).length, 0);
    assert.deepEqual(directory.deleted, [USERS.solo.id]);
  });

  it("refuses last_owner when the only other owner is an organization", async () => {
    const slug = await storePersonal(USERS.solo);
    await srv.stores.teams.addMember(slug, "org:org_harbor");
    const r = await close(USERS.solo);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, "last_owner");
    assert.deepEqual(r.body.error.details.teams, [slug]);
    assert.ok(!srv.stores.teams.deleted.has(slug));
    assert.deepEqual(directory.deleted, []);
  });

  it("answers 500, not a 409, when a subscription takes the team between the checks and the delete", async () => {
    const slug = await storePersonal(USERS.solo);
    const billing = srv.stores.billing;
    const real = billing.clearBillingEmail.bind(billing);
    billing.clearBillingEmail = async (team) => {
      await real(team);
      const b = await billing.get(team);
      srv.stores.teams.billing.set(team, { ...b, ownerSubscriptionId: "sub_9", ownerStatus: "active", version: b.version + 1 });
    };
    const r = await close(USERS.solo);
    assert.equal(r.status, 500);
    assert.ok(!srv.stores.teams.deleted.has(slug));
    assert.deepEqual(directory.deleted, []);
  });

  it("answers 503, calling no Stripe method, when a team has a live subscription but billing is not configured", async () => {
    await srv.close();
    srv = await startTestServer({ now: () => clock, directory });
    const slug = await storePersonal(USERS.solo);
    subscribe(slug);
    const r = await close(USERS.solo, { cancel_subscription: true });
    assert.equal(r.status, 503);
    assert.equal(stripe.calls.length, 0);
    assert.ok(await srv.stores.teams.getTeam(slug, [userPrincipal(USERS.solo.id)]));
  });

  it("ignores a cancellation webhook sync for the deleted team, recreating nothing", async () => {
    const slug = await storePersonal(USERS.solo);
    subscribe(slug);
    assert.equal((await close(USERS.solo, { cancel_subscription: true })).status, 204);
    const before = await srv.stores.billing.get(slug);
    const sync = createBillingSync({ store: srv.stores.billing, logger: silentLogger, now: () => clock });
    assert.equal(await sync.syncFlow(stripe, slug, "sub_1"), "no_team");
    assert.deepEqual(await srv.stores.billing.get(slug), before);
    assert.ok(!srv.stores.teams.teams.has(slug));
  });
});
