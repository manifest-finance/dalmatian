// Upgrades and the Billing Portal: POST and GET /v1/teams/{team}/upgrade and POST /billing-portal,
// against the production app over the in-memory store, with the fake Stripe (test/support/fake-stripe.ts). Every
// response is checked against the contract.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PRICE_MISMATCH_MESSAGE } from "../../src/billing/catalogue.js";
import { StripeHttpClient } from "../../src/billing/stripe.js";
import { StripeError } from "../../src/billing/stripe.js";
import {
  customerEmailKey,
  customerKey,
  EMAIL_CREATE_CREDIT_SLACK_MS,
  EMAIL_CREATE_FAILED,
  EMAIL_CREATE_TIMEOUT_MS,
  REQUEST_BUDGET_MS,
  RESERVATION_STALE_MS,
  REUSE_MARGIN_MS,
} from "../../src/billing/upgrade.js";
import { assertMatchesContract } from "../../src/contract/openapi.js";
import type { Attempt } from "../../src/domain/billing.js";
import { TEAM_SLUG } from "../../src/domain/limits.js";
import { personalSlug } from "../../src/domain/personal.js";
import { FakeStripe } from "../support/fake-stripe.js";
import { startTestServer, USERS, type TestServer } from "../support/server.js";

const UPGRADE = "/v1/teams/{team}/upgrade";
const PORTAL = "/v1/teams/{team}/billing-portal";
const RETURN_URL = "https://lookout.test/billing/return";

describe("upgrade routes", () => {
  let clock: number;
  let stripe: FakeStripe;
  let srv: TestServer;
  beforeEach(async () => {
    clock = Date.parse("2026-12-07T18:00:00Z");
    stripe = new FakeStripe();
    stripe.clock = () => clock;
    srv = await startTestServer({ now: () => clock, billing: { stripe, returnUrl: RETURN_URL } });
  });
  afterEach(async () => {
    await srv.close();
  });

  async function call(
    method: string,
    path: string,
    template: string,
    o: { token?: string; body?: unknown } = {},
  ): Promise<{ status: number; body: any; headers: Headers }> {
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
    return { status: res.status, body, headers: res.headers };
  }
  const start = (o: { token?: string; team?: string; plan?: string } = {}) =>
    call("POST", `/v1/teams/${o.team ?? "acme"}/upgrade`, UPGRADE, { token: o.token, body: { plan: o.plan ?? "pro" } });
  const poll = (o: { token?: string; team?: string } = {}) =>
    call("GET", `/v1/teams/${o.team ?? "acme"}/upgrade`, UPGRADE, { token: o.token });
  const portal = (o: { token?: string; team?: string } = {}) =>
    call("POST", `/v1/teams/${o.team ?? "acme"}/billing-portal`, PORTAL, { token: o.token });

  const attempt = async (id: string): Promise<Attempt> => (await srv.stores.billing.getAttempt("acme", id))!;
  const creates = () => stripe.calls.filter((c) => c.method === "createSession");
  const teamToken = async () => {
    const issued = await call("POST", "/v1/teams/acme/tokens", "/v1/teams/{team}/tokens", { body: { name: "ci" } });
    assert.equal(issued.status, 201);
    return issued.body.token as string;
  };

  /** A reservation left by a request that died `ageMs` ago, optionally with the open session it created in Stripe. */
  async function deadReservation(ageMs: number, withSession: boolean) {
    const customer = await srv.stores.billing.setCustomer("acme", "cus_dead");
    stripe.customers.set(customer, { team: "acme" });
    const id = "upg_0123456789abcdef0123";
    const reservedAt = clock - ageMs;
    const expiresAt = Math.floor(reservedAt / 1000) + 3600;
    const b = await srv.stores.billing.get("acme");
    const request = { customer, "metadata[attempt_id]": id, expires_at: String(expiresAt) };
    const r = await srv.stores.billing.reserve(
      { id, team: "acme", plan: "pro", request, reservedAt, createdBy: "user_1" },
      b.version,
    );
    assert.equal(r, "reserved");
    if (withSession) {
      stripe.addSession({
        id: "cs_dead",
        status: "open",
        payment_status: "unpaid",
        customer,
        metadata: { team: "acme", attempt_id: id },
        expires_at: expiresAt,
      });
    }
    return { id, session: withSession ? stripe.sessions.get("cs_dead")! : null };
  }

  describe("authorization", () => {
    it("refuses a team token at the billing portal, before any Stripe call", async () => {
      const token = await teamToken();
      await start();
      const before = stripe.calls.length;
      const r = await portal({ token });
      assert.equal(r.status, 422);
      assert.equal(r.body.error.code, "validation_failed");
      assert.match(r.body.error.message, /team tokens cannot open the billing portal/);
      assert.equal(stripe.calls.length, before);
    });

    it("lets a team token start and follow an upgrade: only a person on Stripe's page can pay", async () => {
      const token = await teamToken();
      const r = await start({ token });
      assert.equal(r.status, 201);
      assert.equal(r.body.state, "pending");
      assert.match((await attempt(r.body.upgrade_id)).createdBy, /^token:/);
      assert.equal((await poll({ token })).body.upgrade.upgrade_id, r.body.upgrade_id);
    });

    it("answers 404 to a non-member and 401 without a token", async () => {
      assert.equal((await start({ team: "globex" })).status, 404);
      assert.equal((await poll({ team: "globex" })).status, 404);
      assert.equal((await portal({ team: "globex" })).status, 404);
      const res = await fetch(srv.url + "/v1/teams/acme/upgrade", { method: "POST", body: "{}" });
      assert.equal(res.status, 401);
      assert.equal(stripe.calls.length, 0);
    });

    it("lets a person upgrade their own personal team", async () => {
      const r = await start({ token: USERS.solo.token, team: personalSlug(USERS.solo.id) });
      assert.equal(r.status, 201);
      assert.equal(r.body.state, "pending");
    });
  });

  describe("POST /upgrade", () => {
    it("reserves an attempt, creates a subscription Checkout Session under upgrade-<attempt id>, and returns its URL", async () => {
      const r = await start();
      assert.equal(r.status, 201);
      assert.match(r.body.upgrade_id, /^upg_/);
      assert.equal(r.body.plan, "pro");
      assert.equal(r.body.state, "pending");
      assert.match(r.body.url, /^https:\/\/checkout\.stripe\.com\//);
      assert.equal(r.body.expires_at, new Date(clock + 3600_000).toISOString());

      assert.deepEqual(stripe.calls.find((c) => c.method === "createCustomer")!.args, [
        "acme",
        customerEmailKey("acme", USERS.dev.email),
        USERS.dev.email,
      ]);
      assert.deepEqual(
        creates().map((c) => c.args[1]),
        [`upgrade-${r.body.upgrade_id}`],
      );
      const [sessionId] = stripe.sessionParams.keys();
      const params = stripe.sessionParams.get(sessionId)!;
      assert.equal(params.mode, "subscription");
      assert.equal(params["payment_method_types[0]"], "card");
      assert.equal(params["line_items[0][price]"], "price_pro");
      assert.equal(params.client_reference_id, "acme");
      assert.equal(params["metadata[team]"], "acme");
      assert.equal(params["metadata[attempt_id]"], r.body.upgrade_id);
      assert.equal(params["subscription_data[metadata][attempt_id]"], r.body.upgrade_id);
      assert.equal(params["subscription_data[metadata][team]"], "acme");
      assert.equal(params.success_url, RETURN_URL);
      assert.equal(params.cancel_url, RETURN_URL);

      const a = await attempt(r.body.upgrade_id);
      assert.equal(a.state, "pending");
      assert.equal(a.sessionId, sessionId);
      assert.equal(a.createdBy, "user_1");
      assert.deepEqual(a.request, params, "the stored request is exactly what was sent");
      assert.equal((await srv.stores.billing.get("acme")).customerId, [...stripe.customers.keys()][0]);
    });

    it("logs the alarmed line when Stripe charges another price than GET /plans states, and still sells the plan", async () => {
      const mismatches = () => srv.errors.filter((e) => e.msg === PRICE_MISMATCH_MESSAGE).map((e) => e.fields?.team);
      const price = stripe.prices.get("lookout_pro_monthly")!;
      stripe.prices.clear();
      assert.equal((await start()).status, 503);
      assert.deepEqual(mismatches(), ["acme"], "no price in Stripe");

      stripe.prices.set("lookout_pro_monthly", { ...price, unit_amount: 14900 });
      assert.equal((await start()).status, 201);
      assert.deepEqual(mismatches(), ["acme", "acme"], "another price");
    });

    it("logs no error when Stripe charges the price GET /plans states", async () => {
      assert.equal((await start()).status, 201);
      assert.deepEqual(srv.errors, []);
    });

    it("a logger that throws on that line does not fail the upgrade", async () => {
      stripe.prices.get("lookout_pro_monthly")!.unit_amount = 14900;
      srv.errors.push = () => {
        throw new Error("log sink down");
      };
      assert.equal((await start()).status, 201);
    });

    it("refuses a plan that cannot be bought", async () => {
      for (const plan of ["personal", "gold"]) {
        const r = await start({ plan });
        assert.equal(r.status, 422);
        assert.equal(r.body.error.code, "validation_failed");
      }
      assert.equal(stripe.count("createSession"), 0);
    });

    it("refuses with already_subscribed while a live subscription owns the team", async () => {
      const b = await srv.stores.billing.get("acme");
      srv.stores.teams.billing.set("acme", { ...b, ownerSubscriptionId: "sub_1", ownerStatus: "past_due" });
      const r = await start();
      assert.equal(r.status, 409);
      assert.equal(r.body.error.code, "already_subscribed");
      // The portal offers no plan change, so the message must not promise one.
      assert.equal(
        r.body.error.message,
        "the team already has a live subscription; cancel it, update the card or view invoices through POST /billing-portal",
      );
      assert.equal(r.body.error.details, undefined);
      assert.equal(stripe.calls.length, 0);
    });

    // The CLI reads exactly this status, code and message as "no upgrade was started" (lookout-skills
    // cli/src/commands/upgrade.ts, BILLING_OFF); any other wording turns the refusal into "outcome unknown" there.
    const BILLING_OFF = "billing is not configured on this deployment";
    const assertBillingOff = (r: { status: number; body: any }) => {
      assert.equal(r.status, 503);
      assert.equal(r.body.error.code, "internal");
      assert.equal(r.body.error.message, BILLING_OFF);
    };

    it("answers 503 internal, with the message the CLI matches, when the deployment has no billing", async () => {
      await srv.close();
      srv = await startTestServer({ now: () => clock, billing: null });
      assertBillingOff(await start());
      assert.equal((await srv.stores.billing.get("acme")).currentAttemptId, null);
    });

    describe("while new checkouts are paused (LOOKOUT_CHECKOUT_PAUSED)", () => {
      beforeEach(async () => {
        await srv.close();
        srv = await startTestServer({
          now: () => clock,
          billing: { stripe, returnUrl: RETURN_URL, checkoutPaused: true },
        });
      });

      it("refuses an upgrade with the CLI's 503, before any store write or Stripe call", async () => {
        const before = await srv.stores.billing.get("acme");
        assertBillingOff(await start());
        assert.deepEqual(stripe.calls, [], "no Customer, price or Checkout Session is asked for");
        assert.deepEqual(await srv.stores.billing.get("acme"), before, "nothing is reserved");
      });

      it("keeps the billing portal open, so an existing subscriber can still cancel", async () => {
        stripe.customers.set(await srv.stores.billing.setCustomer("acme", "cus_existing"), { team: "acme" });
        const r = await portal();
        assert.equal(r.status, 200);
        assert.match(r.body.url, /^https:\/\/billing\.stripe\.com\//);
        const [customer, returnUrl] = stripe.calls.find((c) => c.method === "createPortalSession")!.args;
        assert.deepEqual([customer, returnUrl], ["cus_existing", RETURN_URL]);
      });
    });

    describe("idempotency", () => {
      it("hands out the same attempt when asked again for the same plan", async () => {
        const first = await start();
        clock += 10 * 60_000;
        const again = await start();
        assert.equal(again.status, 201);
        assert.deepEqual(again.body, first.body);
        assert.equal(stripe.count("createSession"), 1);
        assert.equal(stripe.count("createCustomer"), 1, "the team's Customer is reused");
      });

      it("a lost create response is retried with the same key and parameters, and Stripe replays the one session", async () => {
        stripe.loseResponse("createSession");
        const r = await start();
        assert.equal(r.status, 201);
        assert.equal(r.body.state, "pending");
        const sent = creates();
        assert.equal(sent.length, 2);
        assert.deepEqual(sent[0].args, sent[1].args, "same parameters, same key");
        assert.equal(stripe.sessions.size, 1, "no second session");
        assert.equal((await attempt(r.body.upgrade_id)).sessionId, [...stripe.sessions.keys()][0]);
      });

      it("retries a Stripe 5xx, and leaves the attempt reserving with a 503 once every try fails", async () => {
        stripe.fail("createSession", 3);
        const r = await start();
        assert.equal(r.status, 503);
        assert.equal(r.body.error.code, "internal");
        assert.equal(stripe.count("createSession"), 3);
        const id = (await srv.stores.billing.get("acme")).currentAttemptId!;
        assert.equal((await attempt(id)).state, "reserving");

        clock += RESERVATION_STALE_MS + 1;
        assert.equal((await poll()).body.upgrade.state, "abandoned", "recovery finds no session");
        assert.equal((await start()).status, 201);
      });

      it("does not retry a refused create", async () => {
        stripe.refuse("createSession");
        assert.equal((await start()).status, 503);
        assert.equal(stripe.count("createSession"), 1);
      });

      it("over the real HTTP client, a create whose body is lost after Stripe accepted it is retried under the same key", async () => {
        // Stripe made the session and sent 200 headers, then the socket dropped mid-body: res.text() rejects.
        const keys: (string | undefined)[] = [];
        const bodies: (string | undefined)[] = [];
        const session = {
          id: "cs_http_1",
          status: "open",
          payment_status: "unpaid",
          customer: "cus_http",
          subscription: null,
          invoice: null,
          metadata: {},
          customer_details: null,
          url: "https://checkout.stripe.com/c/pay/cs_http_1",
          expires_at: Math.floor(clock / 1000) + 3600,
        };
        const fetchFn = (async (url: string, init: RequestInit) => {
          const path = new URL(url).pathname;
          if (path === "/v1/customers") return Response.json({ id: "cus_http" });
          if (path === "/v1/prices") return Response.json({ data: [{ id: "price_pro" }] });
          if (path === "/v1/checkout/sessions") {
            keys.push((init.headers as Record<string, string>)["idempotency-key"]);
            bodies.push(init.body as string | undefined);
            if (keys.length === 1) {
              const dropped = new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) });
              return new Response(dropped, { status: 200 });
            }
            return Response.json(session);
          }
          throw new Error(`unexpected ${url}`);
        }) as unknown as typeof fetch;
        await srv.close();
        srv = await startTestServer({
          now: () => clock,
          billing: {
            stripe: new StripeHttpClient({ apiKey: async () => "rk_test_fake", fetch: fetchFn, baseUrl: "https://stripe.test" }),
            returnUrl: RETURN_URL,
          },
        });
        const r = await start();
        assert.equal(r.status, 201);
        assert.equal(r.body.state, "pending");
        assert.equal(r.body.url, session.url);
        assert.equal(keys.length, 2);
        assert.equal(keys[0], `upgrade-${r.body.upgrade_id}`);
        assert.equal(keys[1], keys[0], "the retry reuses the key, so Stripe replays the one session");
        assert.equal(bodies[1], bodies[0], "with the same parameters");
      });
    });

    describe("request budget", () => {
      beforeEach(() => {
        stripe.advance = (ms) => {
          clock += ms;
        };
      });

      // A team token has no email, so the Customer create is the plain one; the create with an email and its own
      // limit are covered under "the Customer's email".

      it("slow failing creates stop at the budget and still answer 503, the attempt left reserving", async () => {
        stripe.delays.set("createSession", 8000); // the HTTP client's per-call timeout
        stripe.fail("createSession", 3);
        const begun = clock;
        const r = await start();
        assert.equal(r.status, 503);
        assert.equal(r.body.error.code, "internal");
        assert.ok(clock - begun <= REQUEST_BUDGET_MS, `Stripe time ${clock - begun} ms is inside the budget`);
        // 0-8 s fails, 8-16 s fails, and the third call is cut off at the deadline rather than running to 24 s.
        assert.equal(stripe.count("createSession"), 3);
        assert.equal(clock - begun, REQUEST_BUDGET_MS);
        const id = (await srv.stores.billing.get("acme")).currentAttemptId!;
        assert.equal((await attempt(id)).state, "reserving");
      });

      it("time spent before the create comes out of the same budget", async () => {
        stripe.delays.set("createCustomer", 15_000);
        stripe.delays.set("createSession", 8000);
        const begun = clock;
        const r = await start({ token: await teamToken() });
        assert.equal(r.status, 503);
        assert.equal(clock - begun, REQUEST_BUDGET_MS, "the create is cut off 5 s in, at the deadline");
        assert.equal(stripe.count("createSession"), 1, "no retry once no useful call fits");
      });

      it("does not retry a failed create when the budget left cannot hold the backoff and a useful call", async () => {
        // The customer takes 19.5 s, so the create fails with 0.5 s left: still before the deadline, but too little
        // for the 250 ms backoff plus MIN_CALL_MS. A check on the deadline alone would retry and succeed here.
        stripe.delays.set("createCustomer", REQUEST_BUDGET_MS - 500);
        stripe.fail("createSession", 1);
        const begun = clock;
        const r = await start({ token: await teamToken() });
        assert.equal(r.status, 503);
        assert.equal(stripe.count("createSession"), 1, "no retry squeezed into the last half second");
        assert.ok(clock - begun < REQUEST_BUDGET_MS, "it answered before the deadline");
      });

      it("a slow create that fits succeeds", async () => {
        stripe.delays.set("createCustomer", 5000);
        stripe.delays.set("createSession", 8000);
        const r = await start({ token: await teamToken() });
        assert.equal(r.status, 201);
        assert.equal(r.body.state, "pending");
      });
    });

    describe("reservation blocked", () => {
      it("a young reservation refuses a new one with upgrade_in_progress, the attempt and Retry-After: 2", async () => {
        const { id } = await deadReservation(5_000, false);
        const r = await start();
        assert.equal(r.status, 409);
        assert.equal(r.body.error.code, "upgrade_in_progress");
        assert.deepEqual(r.body.error.details, { upgrade_id: id, state: "reserving" });
        assert.equal(r.headers.get("retry-after"), "2");
        assert.equal(stripe.count("createSession"), 0);
      });

      it("a reservation the store blocks twice is refused naming no attempt", async () => {
        let calls = 0;
        srv.stores.billing.reserve = async () => {
          calls++;
          return "blocked";
        };
        const r = await start();
        assert.equal(r.status, 409);
        assert.equal(r.body.error.code, "upgrade_in_progress");
        assert.equal(r.body.error.details, undefined);
        assert.equal(r.headers.get("retry-after"), null);
        assert.equal(calls, 2);
        assert.equal(stripe.count("createSession"), 0);
      });

      it("a reservation blocked once is decided again and then made", async () => {
        const reserve = srv.stores.billing.reserve.bind(srv.stores.billing);
        let calls = 0;
        srv.stores.billing.reserve = async (a, v) => (++calls === 1 ? "blocked" : reserve(a, v));
        assert.equal((await start()).status, 201);
        assert.equal(calls, 2);
      });

      it("two concurrent requests create one session", async () => {
        const [a, b] = await Promise.all([start(), start()]);
        assert.ok([a.status, b.status].includes(201), `statuses ${a.status} ${b.status}`);
        assert.ok([a.status, b.status].every((s) => s === 201 || s === 409), `statuses ${a.status} ${b.status}`);
        assert.equal(stripe.count("createSession"), 1);
        assert.equal(stripe.customers.size, 1);
      });

      it("an attempt being paid refuses a new one, without Retry-After", async () => {
        const first = await start();
        await srv.stores.billing.transitionAttempt("acme", first.body.upgrade_id, "pending", "processing", {}, clock);
        const r = await start();
        assert.equal(r.status, 409);
        assert.deepEqual(r.body.error.details, { upgrade_id: first.body.upgrade_id, state: "processing" });
        assert.equal(r.headers.get("retry-after"), null);
      });
    });

    describe("replaced sessions", () => {
      it("expires a link close to its deadline before reserving a new one", async () => {
        const first = await start();
        const old = await attempt(first.body.upgrade_id);
        clock = old.expiresAt! - REUSE_MARGIN_MS + 1;
        const r = await start();
        assert.equal(r.status, 201);
        assert.notEqual(r.body.upgrade_id, first.body.upgrade_id);
        assert.notEqual(r.body.url, first.body.url);
        assert.deepEqual(
          stripe.calls.filter((c) => c.method === "expireSession").map((c) => c.args[0]),
          [old.sessionId],
        );
        assert.equal(stripe.sessions.get(old.sessionId!)!.status, "expired");
        assert.equal((await attempt(old.id)).state, "expired");
        assert.equal((await srv.stores.billing.get("acme")).currentAttemptId, r.body.upgrade_id);
      });

      it("a replaced link that was paid first is not expired: the attempt is processing and no new one starts", async () => {
        const first = await start();
        const old = await attempt(first.body.upgrade_id);
        stripe.pay(old.sessionId!);
        clock = old.expiresAt! - 60_000;
        const r = await start();
        assert.equal(r.status, 409);
        assert.equal(r.body.error.code, "upgrade_in_progress");
        assert.deepEqual(r.body.error.details, { upgrade_id: old.id, state: "processing" });
        const after = await attempt(old.id);
        assert.equal(after.state, "processing");
        assert.equal(after.subscriptionId, stripe.sessions.get(old.sessionId!)!.subscription);
        assert.equal(stripe.count("createSession"), 1);
      });

      it("completes a takeover's queued expiry of the replaced session", async () => {
        const first = await start();
        const old = await attempt(first.body.upgrade_id);
        const b = await srv.stores.billing.get("acme");
        const action = { kind: "expire_session" as const, attemptId: old.id, sessionId: old.sessionId };
        srv.stores.teams.billing.set("acme", { ...b, pendingActions: [action] });
        clock = old.expiresAt! - 60_000;
        assert.equal((await start()).status, 201);
        assert.deepEqual((await srv.stores.billing.get("acme")).pendingActions, []);
      });

      it("a Stripe failure on the expire call answers 503 and keeps the attempt", async () => {
        const first = await start();
        const old = await attempt(first.body.upgrade_id);
        clock = old.expiresAt! - 60_000;
        stripe.fail("expireSession");
        const r = await start();
        assert.equal(r.status, 503);
        assert.equal((await attempt(old.id)).state, "pending");
      });
    });

    describe("stale reservations", () => {
      it("recovers one whose session exists, and hands out that session", async () => {
        const { id, session } = await deadReservation(RESERVATION_STALE_MS + 1, true);
        const r = await start();
        assert.equal(r.status, 201);
        assert.equal(r.body.upgrade_id, id);
        assert.equal(r.body.url, session!.url);
        assert.equal(stripe.count("createSession"), 0, "recovery never creates a session");
      });

      it("recovers one whose session was paid by syncing it: already_subscribed, and no second session", async () => {
        const { id } = await deadReservation(RESERVATION_STALE_MS + 1, true);
        stripe.pay("cs_dead");
        const r = await start();
        assert.equal(r.status, 409);
        assert.equal(r.body.error.code, "already_subscribed");
        assert.equal((await attempt(id)).state, "complete");
        assert.equal(srv.team("acme").plan, "pro");
        assert.equal(stripe.count("createSession"), 0);
      });

      it("a paid stale recovery whose sync fails answers upgrade_in_progress with the attempt processing", async () => {
        const { id } = await deadReservation(RESERVATION_STALE_MS + 1, true);
        stripe.pay("cs_dead");
        stripe.fail("getSubscription");
        const r = await start();
        assert.equal(r.status, 409);
        assert.equal(r.body.error.code, "upgrade_in_progress");
        assert.deepEqual(r.body.error.details, { upgrade_id: id, state: "processing" });
        assert.equal(srv.team("acme").plan, "starter");
      });

      it("abandons one with no session, then reserves a new attempt", async () => {
        const { id } = await deadReservation(RESERVATION_STALE_MS + 1, false);
        const r = await start();
        assert.equal(r.status, 201);
        assert.notEqual(r.body.upgrade_id, id);
        assert.equal((await attempt(id)).state, "abandoned");
      });
    });
  });

  describe("GET /upgrade", () => {
    it("reports the plan and no attempt before any upgrade", async () => {
      const r = await poll();
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { plan: "starter", limit: 10, upgrade: null, subscription: null });
      assert.equal(stripe.calls.length, 0);
    });

    describe("subscription", () => {
      const owned = async (patch: Record<string, unknown>) => {
        const b = await srv.stores.billing.get("acme");
        srv.stores.teams.billing.set("acme", { ...b, ownerSubscriptionId: "sub_1", ...patch });
      };

      it("reports the owner subscription's plan, status and period end from the billing record, calling nothing", async () => {
        await owned({ ownerStatus: "active", plan: "pro", currentPeriodEnd: Date.parse("2027-01-07T18:00:00Z") });
        const r = await poll();
        assert.deepEqual(r.body.subscription, {
          plan: "pro",
          status: "active",
          current_period_end: "2027-01-07T18:00:00.000Z",
          cancels_at: null,
          renews: true,
        });
        assert.equal(stripe.calls.length, 0);
      });

      it("reports a scheduled cancellation: still active, cancels_at set, not renewing", async () => {
        const end = Date.parse("2027-01-18T07:45:00Z");
        await owned({ ownerStatus: "active", plan: "pro", currentPeriodEnd: end, cancelsAt: end });
        const r = await poll();
        assert.equal(r.status, 200);
        assert.deepEqual(r.body.subscription, {
          plan: "pro",
          status: "active",
          current_period_end: "2027-01-18T07:45:00.000Z",
          cancels_at: "2027-01-18T07:45:00.000Z",
          renews: false,
        });
      });

      it("renews only while active or trialing with nothing scheduled", async () => {
        const end = Date.parse("2027-01-07T18:00:00Z");
        const cases: [string, number | null, boolean][] = [
          ["trialing", null, true],
          ["trialing", end, false],
          ["past_due", null, false],
          ["unpaid", null, false],
          ["canceled", end, false],
        ];
        for (const [ownerStatus, cancelsAt, renews] of cases) {
          await owned({ ownerStatus, plan: "pro", currentPeriodEnd: end, cancelsAt });
          const r = await poll();
          assert.equal(r.status, 200, ownerStatus);
          assert.equal(r.body.subscription.renews, renews, `${ownerStatus} ${cancelsAt}`);
          assert.equal(r.body.subscription.cancels_at, cancelsAt === null ? null : new Date(end).toISOString());
        }
      });

      it("keeps showing an owner that stopped being live, while plan and limit are the team's own", async () => {
        await owned({ ownerStatus: "canceled", plan: "pro", currentPeriodEnd: null });
        const r = await poll();
        assert.deepEqual([r.body.plan, r.body.limit], ["starter", 10]);
        assert.deepEqual(r.body.subscription, {
          plan: "pro",
          status: "canceled",
          current_period_end: null,
          cancels_at: null,
          renews: false,
        });
      });

      it("shows past_due, so a failed renewal is visible while the team keeps the plan", async () => {
        await owned({ ownerStatus: "past_due", plan: "pro", currentPeriodEnd: Date.parse("2027-01-07T18:00:00Z") });
        assert.equal((await poll()).body.subscription.status, "past_due");
      });

      it("is null while no subscription has owned the team, a Customer alone included", async () => {
        await srv.stores.billing.setCustomer("acme", "cus_1");
        assert.equal((await poll()).body.subscription, null);
        await owned({ ownerStatus: null });
        assert.equal((await poll()).body.subscription, null, "an owner with no recorded status is not reported");
      });

      it("is readable with a team token, like the rest of GET /upgrade", async () => {
        await owned({ ownerStatus: "active", plan: "pro", currentPeriodEnd: null });
        const token = await teamToken();
        assert.equal((await poll({ token })).body.subscription.status, "active");
      });

      it("after a paid checkout syncs, shows the new owner as active", async () => {
        const { id } = await deadReservation(RESERVATION_STALE_MS + 1, true);
        stripe.pay("cs_dead");
        const r = await poll();
        assert.equal(r.body.upgrade.upgrade_id, id);
        assert.equal(r.body.upgrade.state, "complete");
        assert.equal(r.body.subscription.plan, "pro");
        assert.equal(r.body.subscription.status, "active");
        assert.equal(r.body.subscription.cancels_at, null);
        assert.equal(r.body.subscription.renews, true);
      });
    });

    it("reports a pending attempt without calling Stripe", async () => {
      const first = await start();
      const before = stripe.calls.length;
      assert.deepEqual((await poll()).body.upgrade, first.body);
      assert.equal(stripe.calls.length, before);
    });

    it("never reports expired from the clock alone: a past-deadline link that was paid reads processing", async () => {
      const first = await start();
      const a = await attempt(first.body.upgrade_id);
      stripe.pay(a.sessionId!);
      clock = a.expiresAt! + 1;
      assert.equal((await poll()).body.upgrade.state, "processing");
    });

    it("reports expired once Stripe says the session expired", async () => {
      const first = await start();
      const a = await attempt(first.body.upgrade_id);
      stripe.sessions.get(a.sessionId!)!.status = "expired";
      clock = a.expiresAt! + 1;
      assert.equal((await poll()).body.upgrade.state, "expired");
      assert.equal((await attempt(a.id)).state, "expired");
    });

    it("keeps a past-deadline link pending while Stripe still reports it open (clock skew)", async () => {
      const first = await start();
      clock = (await attempt(first.body.upgrade_id)).expiresAt! + 1;
      assert.equal((await poll()).body.upgrade.state, "pending");
    });

    it("reports the stored state when Stripe cannot be asked, and asks again on the next poll", async () => {
      const first = await start();
      const a = await attempt(first.body.upgrade_id);
      stripe.sessions.get(a.sessionId!)!.status = "expired";
      clock = a.expiresAt! + 1;
      stripe.fail("getSession");
      const r = await poll();
      assert.equal(r.status, 200);
      assert.equal(r.body.upgrade.state, "pending");
      assert.equal((await poll()).body.upgrade.state, "expired");
    });

    it("recovers a stale reservation", async () => {
      const { id } = await deadReservation(RESERVATION_STALE_MS + 1, true);
      const r = await poll();
      assert.equal(r.body.upgrade.upgrade_id, id);
      assert.equal(r.body.upgrade.state, "pending");
    });

    it("recovers a stale reservation whose session was paid as complete, with the new plan", async () => {
      const { id } = await deadReservation(RESERVATION_STALE_MS + 1, true);
      stripe.pay("cs_dead");
      const r = await poll();
      assert.equal(r.body.upgrade.upgrade_id, id);
      assert.equal(r.body.upgrade.state, "complete");
      assert.equal(r.body.plan, "pro");
      assert.equal(r.body.limit, 100);
    });
  });

  // A Customer this request creates carries the requester's email, so Checkout opens with it filled in. An
  // existing Customer is never updated: Checkout collects the email itself and Stripe saves it on the Customer.
  describe("the Customer's email", () => {
    const customerOf = async () => stripe.customers.get((await srv.stores.billing.get("acme")).customerId!)!;
    const customerCreates = () => stripe.calls.filter((c) => c.method === "createCustomer");

    it("creates a new Customer with the requester's email, under a key for that team and address", async () => {
      const r = await start();
      assert.equal(r.status, 201);
      assert.equal(r.body.state, "pending");
      assert.deepEqual(
        customerCreates().map((c) => c.args),
        [["acme", customerEmailKey("acme", USERS.dev.email), USERS.dev.email]],
      );
      assert.equal((await customerOf()).email, USERS.dev.email);
      assert.equal(
        (creates()[0].args[0] as Record<string, string>).customer,
        (await srv.stores.billing.get("acme")).customerId,
      );
    });

    it("the key names neither the address nor a key another address or a team token would use", () => {
      const key = customerEmailKey("acme", USERS.dev.email);
      assert.match(key, /^customer-email:acme:[0-9a-f]{16}$/);
      assert.ok(!key.includes(USERS.dev.email.split("@")[0]));
      assert.notEqual(key, customerEmailKey("acme", USERS.ops.email));
      assert.notEqual(key, customerEmailKey("globex", USERS.dev.email), "the same address on another team");
      assert.notEqual(key, "customer-acme");
    });

    // Review round 5: the earlier customer-<slug>-<hash> was exactly the plain key of the valid slug <slug>-<hash>.
    it("no team's plain key can equal any team's email key: a slug cannot contain a colon", () => {
      const hash = createHash("sha256").update(USERS.dev.email).digest("hex").slice(0, 16);
      for (const slug of ["acme", `acme-${hash}`, "email", `email-acme-${hash}`, personalSlug(USERS.dev.id)]) {
        assert.ok(TEAM_SLUG.test(slug), `${slug} is a valid slug`);
        assert.ok(!customerKey(slug).includes(":"), `${slug}'s plain key has no colon`);
        assert.notEqual(customerKey(slug), customerEmailKey("acme", USERS.dev.email));
      }
    });

    it("never updates an existing Customer: the Stripe calls are the same as without an email", async () => {
      const id = await srv.stores.billing.setCustomer("acme", "cus_existing");
      stripe.customers.set(id, { team: "acme" });
      const r = await start();
      assert.equal(r.status, 201);
      assert.deepEqual(
        stripe.calls.map((c) => c.method),
        ["priceForLookupKey", "createSession"],
      );
      assert.equal((await customerOf()).email, undefined, "left for Checkout to collect");
    });

    it("an identity with no email (a team token) creates the Customer exactly as before", async () => {
      const token = await teamToken();
      const r = await start({ token });
      assert.equal(r.status, 201);
      assert.deepEqual(
        customerCreates().map((c) => c.args),
        [["acme", "customer-acme"]],
      );
      assert.equal((await customerOf()).email, undefined);
    });

    it("a retry after a lost create response gets back the same Customer, with its email", async () => {
      stripe.loseResponse("createCustomer");
      const lost = await start();
      assert.equal(lost.status, 503);
      const r = await start();
      assert.equal(r.status, 201);
      assert.equal(stripe.customers.size, 1, "Stripe replayed the first create");
      assert.equal((await customerOf()).email, USERS.dev.email);
    });

    it("two members starting at once create two Customers; the first stored is used, the other logged unused", async () => {
      // Both creates finish in Stripe before either request stores its id, so one conditional write must lose.
      const create = stripe.createCustomer.bind(stripe);
      let release!: () => void;
      const bothCreated = new Promise<void>((done) => (release = done));
      let arrived = 0;
      stripe.createCustomer = async (team: string, key: string, email?: string) => {
        const id = await create(team, key, email);
        arrived += 1;
        if (arrived === 2) release();
        await bothCreated;
        return id;
      };
      const [a, b] = await Promise.all([start(), start({ token: USERS.ops.token })]);
      assert.ok([a.status, b.status].includes(201), "at least one request created a session");
      const ids = customerCreates().map((c) => c.args[1]);
      assert.equal(new Set(ids).size, 2, "one create key per address");
      assert.equal(stripe.customers.size, 2, "two distinct Customers");
      const stored = (await srv.stores.billing.get("acme")).customerId!;
      const unused = [...stripe.customers.keys()].find((id) => id !== stored)!;
      assert.deepEqual(
        srv.infos.filter((l) => l.msg === "unused Stripe customer").map((l) => l.fields),
        [{ team: "acme", customer: unused, stored }],
      );
      assert.ok(creates().length >= 1, "a session was created");
      for (const c of creates()) {
        assert.equal((c.args[0] as Record<string, string>).customer, stored, "every session uses the stored Customer");
      }
    });

    it("a create Stripe refuses for the email is made again without it, logged without the address", async () => {
      const create = stripe.createCustomer.bind(stripe);
      stripe.createCustomer = async (team: string, key: string, email?: string) => {
        if (email !== undefined) throw new StripeError(400, "email_invalid", `Invalid email address: ${email}`);
        return create(team, key);
      };
      const r = await start();
      assert.equal(r.status, 201, "the same answer as without an email");
      assert.equal(r.body.state, "pending");
      assert.equal((await customerOf()).email, undefined);
      const logged = srv.errors.find((e) => e.msg === EMAIL_CREATE_FAILED);
      assert.deepEqual(logged?.fields, { team: "acme", status: 400, code: "email_invalid" });
      assert.ok(!JSON.stringify(srv.errors).includes(USERS.dev.email), "the address is in no logged error");
      assert.ok(!JSON.stringify(r.body).includes(USERS.dev.email), "nor in the response");
    });

    it("a logger that throws on that refusal does not fail the upgrade", async () => {
      const create = stripe.createCustomer.bind(stripe);
      stripe.createCustomer = async (team: string, key: string, email?: string) => {
        if (email !== undefined) throw new StripeError(400, "email_invalid", "refused");
        return create(team, key);
      };
      srv.errors.push = () => {
        throw new Error("log sink down");
      };
      const r = await start();
      assert.equal(r.status, 201);
    });

    it("a network error before the create's time limit is reported as without an email (503), with no create without it", async () => {
      stripe.loseResponse("createCustomer");
      const r = await start();
      assert.equal(r.status, 503);
      assert.equal(customerCreates().length, 1);
      assert.equal(customerCreates()[0].args.length, 3, "the one create was the one with the email");
    });

    it("a 5xx on the create is reported as without an email (503), with no create without it", async () => {
      stripe.fail("createCustomer");
      const r = await start();
      assert.equal(r.status, 503);
      assert.equal(customerCreates().length, 1);
    });

    // Review round 5: only a 4xx refusal falls back; any other status the client surfaces is reported.
    // Review round 6: count the creates themselves; round 4's fallback made a second one and logged another message.
    it("a non-4xx status that is not retryable (a 3xx) is reported, with no create without the email", async () => {
      const withEmail: boolean[] = [];
      stripe.createCustomer = async (_team: string, _key: string, email?: string) => {
        withEmail.push(email !== undefined);
        throw new StripeError(302, null, "redirected");
      };
      const r = await start();
      assert.equal(r.status, 503);
      assert.deepEqual(withEmail, [true], "one create, the one with the email");
    });

    // Review round 6: 409 and 429 are retryable statuses, but the Customer create makes one attempt and reports them.
    for (const status of [409, 429]) {
      it(`a ${status} on the create is one attempt and a 503, with no create without the email`, async () => {
        const withEmail: boolean[] = [];
        stripe.createCustomer = async (_team: string, _key: string, email?: string) => {
          withEmail.push(email !== undefined);
          throw new StripeError(status, status === 409 ? "idempotency_key_in_use" : "rate_limit", "busy");
        };
        const r = await start();
        assert.equal(r.status, 503);
        assert.deepEqual(withEmail, [true]);
        assert.ok(!srv.errors.some((e) => e.msg === EMAIL_CREATE_FAILED), "no fallback logged");
      });
    }

    // Review round 6: a refused or slow create with the email leaves the create without it, and every call after, the
    // budget they would have had with no email: the request deadline moves out by the failed create's time, which
    // EMAIL_CREATE_TIMEOUT_MS caps.
    describe("a failed create with the email costs the rest of the request nothing", () => {
      const EMAIL_CALL_MS = 7_900;
      let emailCallMs: number;
      beforeEach(() => {
        stripe.advance = (ms) => {
          clock += ms;
        };
        emailCallMs = EMAIL_CALL_MS;
        // The create with the email is told apart by its third argument; the fake cuts it off at the client's limit.
        stripe.delayOf = (method, args) =>
          method === "createCustomer" && args.length === 3 ? emailCallMs : undefined;
      });
      const plain = (customer: number, price: number, session: number) => {
        stripe.delays.set("createCustomer", customer);
        stripe.delays.set("priceForLookupKey", price);
        stripe.delays.set("createSession", session);
      };
      const timed = async (opts?: { token?: string }) => {
        const begun = clock;
        const r = await start(opts);
        return { status: r.status, elapsed: clock - begun };
      };

      it("the reviewer's case: 4 + 4 + 5 s of calls fit without an email (201 at 13 s)", async () => {
        plain(4000, 4000, 5000);
        assert.deepEqual(await timed({ token: await teamToken() }), { status: 201, elapsed: 13_000 });
      });

      // The fixture is a create that would succeed after 7.9 s. A refusal that slow looks the same to the route: the
      // client's timer cuts the call off at the limit before any answer arrives, so the answer is never seen.
      it("the reviewer's case, a 7.9 s create with the email: cut off at the limit, then 4 + 4 + 5 s fits (201)", async () => {
        plain(4000, 4000, 5000);
        assert.deepEqual(await timed(), { status: 201, elapsed: EMAIL_CREATE_TIMEOUT_MS + 13_000 });
        assert.equal((await customerOf()).email, undefined, "created without the email");
        assert.deepEqual(
          customerCreates().map((c) => c.args.length),
          [3, 2],
        );
        const logged = srv.errors.find((e) => e.msg === EMAIL_CREATE_FAILED);
        assert.deepEqual(logged?.fields, { team: "acme", status: 0, code: null }, "logged as the timeout it was");
      });

      it("a refusal just inside the limit: the rest still gets the full budget (201)", async () => {
        plain(4000, 4000, 5000);
        emailCallMs = EMAIL_CREATE_TIMEOUT_MS - 1;
        stripe.refuse("createCustomer");
        assert.deepEqual(await timed(), { status: 201, elapsed: EMAIL_CREATE_TIMEOUT_MS - 1 + 13_000 });
        const logged = srv.errors.find((e) => e.msg === EMAIL_CREATE_FAILED);
        assert.deepEqual(logged?.fields, { team: "acme", status: 400, code: "parameter_invalid" });
      });

      // The cutoff: calls that need exactly REQUEST_BUDGET_MS fit with or without the failed create; one more ms fits
      // in neither.
      it("at the cutoff, 20 s of calls fit without an email (201)", async () => {
        plain(6000, 6000, 8000);
        assert.deepEqual(await timed({ token: await teamToken() }), { status: 201, elapsed: REQUEST_BUDGET_MS });
      });

      it("at the cutoff, 20 s of calls still fit after a create with the email that timed out (201)", async () => {
        plain(6000, 6000, 8000);
        assert.deepEqual(await timed(), { status: 201, elapsed: EMAIL_CREATE_TIMEOUT_MS + REQUEST_BUDGET_MS });
      });

      it("at the cutoff, 20 s of calls still fit after a refusal just inside the limit (201)", async () => {
        plain(6000, 6000, 8000);
        emailCallMs = EMAIL_CREATE_TIMEOUT_MS - 1;
        stripe.refuse("createCustomer");
        assert.deepEqual(await timed(), {
          status: 201,
          elapsed: EMAIL_CREATE_TIMEOUT_MS - 1 + REQUEST_BUDGET_MS,
        });
      });

      it("past the cutoff by 1 ms, the request fails without an email: 503 at the budget", async () => {
        plain(6000, 6001, 8000);
        assert.deepEqual(await timed({ token: await teamToken() }), { status: 503, elapsed: REQUEST_BUDGET_MS });
      });

      it("past the cutoff by 1 ms, it fails the same way after a timed-out create: 503 at the extended budget", async () => {
        plain(6000, 6001, 8000);
        assert.deepEqual(await timed(), { status: 503, elapsed: EMAIL_CREATE_TIMEOUT_MS + REQUEST_BUDGET_MS });
      });

      // Review round 7: a network error is reported whenever it arrives; only the client's own timer is the cut-off.
      it("a network error 25 ms before the limit is reported (503), with no create without the email", async () => {
        plain(0, 0, 0);
        const withEmail: boolean[] = [];
        const create = stripe.createCustomer.bind(stripe);
        stripe.createCustomer = async (team: string, key: string, email?: string) => {
          withEmail.push(email !== undefined);
          if (email === undefined) return create(team, key);
          clock += EMAIL_CREATE_TIMEOUT_MS - 25;
          throw new StripeError(0, null, "socket hang up");
        };
        const r = await start();
        assert.equal(r.status, 503);
        assert.deepEqual(withEmail, [true]);
        assert.ok(!srv.errors.some((e) => e.msg === EMAIL_CREATE_FAILED), "no fallback logged");
      });

      it("over the real HTTP client, a socket error at 1,975 ms is reported (503), with one create", async () => {
        const customerPosts: string[] = [];
        const fetchFn = (async (url: string, init: RequestInit) => {
          const path = new URL(url).pathname;
          if (path === "/v1/customers") {
            customerPosts.push(init.body as string);
            clock += 1975;
            assert.equal(init.signal?.aborted, false, "the call's timer is still running");
            throw new TypeError("socket hang up");
          }
          throw new Error(`unexpected ${url}`);
        }) as unknown as typeof fetch;
        await srv.close();
        srv = await startTestServer({
          now: () => clock,
          billing: {
            stripe: new StripeHttpClient({
              apiKey: async () => "rk_test_fake",
              fetch: fetchFn,
              baseUrl: "https://stripe.test",
              now: () => clock,
            }),
            returnUrl: RETURN_URL,
          },
        });
        const r = await start();
        assert.equal(r.status, 503);
        assert.equal(customerPosts.length, 1, "no second create without the email");
        assert.ok(customerPosts[0].includes("email="), "the one create carried the email");
      });

      // Review round 7: the credit is capped, so a timeout delivered late cannot stretch the Stripe deadline.
      it("a timeout delivered 400 ms late is credited only up to the cap: the deadline ends at 22.25 s", async () => {
        plain(6000, 6000, 8000);
        const create = stripe.createCustomer.bind(stripe);
        stripe.createCustomer = async (team: string, key: string, email?: string) => {
          if (email === undefined) return create(team, key);
          clock += EMAIL_CREATE_TIMEOUT_MS + 400;
          throw new StripeError(0, null, "timed out", true);
        };
        const cap = EMAIL_CREATE_TIMEOUT_MS + EMAIL_CREATE_CREDIT_SLACK_MS;
        assert.deepEqual(await timed(), { status: 503, elapsed: REQUEST_BUDGET_MS + cap });
      });

      it("after that late timeout, calls that fit in what the cap leaves still succeed (201)", async () => {
        const lateBy = 400;
        // The fallback starts 2.4 s in with a deadline 22.25 s in: 19.85 s for the calls.
        plain(6000, 6000, 8000 - (lateBy - EMAIL_CREATE_CREDIT_SLACK_MS));
        const create = stripe.createCustomer.bind(stripe);
        stripe.createCustomer = async (team: string, key: string, email?: string) => {
          if (email === undefined) return create(team, key);
          clock += EMAIL_CREATE_TIMEOUT_MS + lateBy;
          throw new StripeError(0, null, "timed out", true);
        };
        const cap = EMAIL_CREATE_TIMEOUT_MS + EMAIL_CREATE_CREDIT_SLACK_MS;
        assert.deepEqual(await timed(), { status: 201, elapsed: REQUEST_BUDGET_MS + cap });
      });

      // Review round 7: the fallback's log line is credited (within the cap), so it does not cost the cutoff work.
      it("a 100 ms log line on the fallback is credited: 20 s of calls still fit after a timeout (201)", async () => {
        plain(6000, 6000, 8000);
        const push = srv.errors.push.bind(srv.errors);
        srv.errors.push = (...lines) => {
          clock += 100;
          return push(...lines);
        };
        assert.deepEqual(await timed(), {
          status: 201,
          elapsed: EMAIL_CREATE_TIMEOUT_MS + 100 + REQUEST_BUDGET_MS,
        });
      });

      it("a create with the email that answers within the limit is used, and costs what a create without it would", async () => {
        plain(6000, 6000, 6000);
        emailCallMs = 1500;
        assert.deepEqual(await timed(), { status: 201, elapsed: 13_500 });
        assert.equal((await customerOf()).email, USERS.dev.email);
        assert.deepEqual(
          customerCreates().map((c) => c.args.length),
          [3],
        );
      });

      // Stripe may finish a create the client gave up on. The fallback then makes a second Customer under the plain
      // key; the first is never stored and is the documented unlogged orphan.
      it("a create with the email cut off after Stripe made it leaves that Customer unused; the team gets the other", async () => {
        plain(0, 0, 0);
        emailCallMs = 0;
        const create = stripe.createCustomer.bind(stripe);
        stripe.createCustomer = async (team: string, key: string, email?: string) => {
          if (email === undefined) return create(team, key);
          await create(team, key, email);
          clock += EMAIL_CREATE_TIMEOUT_MS;
          throw new StripeError(0, null, "timed out", true);
        };
        const r = await start();
        assert.equal(r.status, 201);
        assert.equal(stripe.customers.size, 2, "the one Stripe made in the cut-off call, and the one stored");
        const stored = await customerOf();
        assert.equal(stored.email, undefined, "the team has the Customer made without the email");
        assert.equal(
          (creates()[0].args[0] as Record<string, string>).customer,
          (await srv.stores.billing.get("acme")).customerId,
        );
        assert.ok(!srv.infos.some((l) => l.msg === "unused Stripe customer"), "the orphan is not logged");
      });
    });

    it("the billing portal never writes the Customer's email", async () => {
      const id = await srv.stores.billing.setCustomer("acme", "cus_existing");
      stripe.customers.set(id, { team: "acme" });
      const r = await portal();
      assert.equal(r.status, 200);
      assert.deepEqual(
        stripe.calls.map((c) => c.method),
        ["portalConfigurations", "createPortalSession"],
      );
      assert.equal((await customerOf()).email, undefined);
    });
  });

  describe("POST /billing-portal", () => {
    it("returns a portal URL for the team's Customer", async () => {
      await start();
      const r = await portal();
      assert.equal(r.status, 200);
      assert.match(r.body.url, /^https:\/\/billing\.stripe\.com\//);
      const [customer, returnUrl, configuration] = stripe.calls.find((c) => c.method === "createPortalSession")!.args;
      assert.equal(customer, (await srv.stores.billing.get("acme")).customerId);
      assert.equal(returnUrl, RETURN_URL);
      assert.equal(configuration, "bpc_lookout", "the session uses the code-defined configuration");
    });

    it("answers 500 internal, and opens no portal, when Stripe has no Dalmatian portal configuration", async () => {
      await start();
      stripe.portalConfigurationIds = [];
      const res = await fetch(srv.url + "/v1/teams/acme/billing-portal", {
        method: "POST",
        headers: { authorization: `Bearer ${USERS.dev.token}` },
      });
      assert.equal(res.status, 500);
      assert.equal((await res.json()).error.code, "internal");
      assert.equal(
        stripe.calls.filter((c) => c.method === "createPortalSession").length,
        0,
        "never falls back to the account's Dashboard-managed default configuration",
      );
    });

    // Through the real HTTP client against Stripe's list API: metadata is not unique in Stripe, and
    // the list is paginated, so the route must read every page and use a configuration only when exactly one is
    // marked.
    describe("choosing the portal configuration over Stripe's list API", () => {
      type Config = { id: string; active: boolean; is_default: boolean; metadata: Record<string, string> };
      const marked = (id: string, is_default = false): Config => ({
        id,
        active: true,
        is_default,
        metadata: { lookout_portal: "api" },
      });
      const unmarked = (id: string, is_default = false): Config => ({ id, active: true, is_default, metadata: {} });

      /** Serves `pages` as GET /v1/billing_portal/configurations (honouring starting_after) and records sessions. */
      async function serveStripe(pages: Config[][], endless = false) {
        const sessions: URLSearchParams[] = [];
        const fetchFn = (async (url: string, init: RequestInit) => {
          const u = new URL(url);
          if (u.pathname === "/v1/billing_portal/configurations") {
            const after = u.searchParams.get("starting_after");
            const i = after === null ? 0 : pages.findIndex((p) => p.at(-1)?.id === after) + 1;
            const page = endless ? [unmarked(`bpc_page_${i}`)] : (pages[i] ?? []);
            if (endless) pages[i] = page;
            // Stripe's own filter, so a request that asks it to leave out the default is served as Stripe would.
            const isDefault = u.searchParams.get("is_default");
            const data = isDefault === null ? page : page.filter((c) => String(c.is_default) === isDefault);
            return Response.json({ object: "list", data, has_more: endless || i < pages.length - 1 });
          }
          if (u.pathname === "/v1/billing_portal/sessions") {
            sessions.push(new URLSearchParams(init.body as string));
            return Response.json({ url: "https://billing.stripe.com/p/session/test_http" });
          }
          throw new Error(`unexpected ${url}`);
        }) as unknown as typeof fetch;
        await srv.close();
        srv = await startTestServer({
          now: () => clock,
          billing: {
            stripe: new StripeHttpClient({ apiKey: async () => "rk_test_fake", fetch: fetchFn, baseUrl: "https://stripe.test" }),
            returnUrl: RETURN_URL,
          },
        });
        await srv.stores.billing.setCustomer("acme", "cus_http");
        return sessions;
      }

      /** The contract documents no 500 for this route, so a refusal is read without the contract check. */
      const refused = async () => {
        const res = await fetch(srv.url + "/v1/teams/acme/billing-portal", {
          method: "POST",
          headers: { authorization: `Bearer ${USERS.dev.token}` },
        });
        return { status: res.status, code: (await res.json()).error.code as string };
      };

      it("refuses, and opens no portal, when two configurations carry the marker", async () => {
        const sessions = await serveStripe([[marked("bpc_newer_copy"), unmarked("bpc_other"), marked("bpc_managed")]]);
        const r = await refused();
        assert.equal(r.status, 500);
        assert.equal(r.code, "internal");
        assert.equal(sessions.length, 0, "neither marked configuration reaches session creation");
      });

      it("finds the one marked configuration on a later page", async () => {
        const first = Array.from({ length: 100 }, (_, i) => unmarked(`bpc_u${i}`));
        const sessions = await serveStripe([first, [unmarked("bpc_x"), marked("bpc_managed")]]);
        const r = await portal();
        assert.equal(r.status, 200);
        assert.equal(sessions.length, 1);
        assert.equal(sessions[0].get("configuration"), "bpc_managed");
      });

      // Stripe makes an account's first configuration its default, so the managed one can be it.
      it("opens the portal with the marked configuration when it is the account's default", async () => {
        const sessions = await serveStripe([[unmarked("bpc_other"), marked("bpc_managed_default", true)]]);
        const r = await portal();
        assert.equal(r.status, 200);
        assert.equal(sessions.length, 1);
        assert.equal(sessions[0].get("configuration"), "bpc_managed_default");
      });

      it("refuses, and opens no portal, when only an unmarked default exists", async () => {
        const sessions = await serveStripe([[unmarked("bpc_dashboard_default", true), unmarked("bpc_other")]]);
        const r = await refused();
        assert.equal(r.status, 500);
        assert.equal(r.code, "internal");
        assert.equal(sessions.length, 0, "never falls back to an unmarked default");
      });

      it("refuses when a second marked configuration is on a later page", async () => {
        const first = [marked("bpc_managed"), ...Array.from({ length: 99 }, (_, i) => unmarked(`bpc_u${i}`))];
        const sessions = await serveStripe([first, [marked("bpc_leftover")]]);
        const r = await refused();
        assert.equal(r.status, 500);
        assert.equal(r.code, "internal");
        assert.equal(sessions.length, 0);
      });

      it("refuses when the list does not end, rather than answer from part of it", async () => {
        const sessions = await serveStripe([], true);
        const r = await refused();
        assert.equal(r.status, 500);
        assert.equal(r.code, "internal");
        assert.equal(sessions.length, 0);
      });
    });

    it("answers 422 when the team has no Stripe Customer yet", async () => {
      const r = await portal();
      assert.equal(r.status, 422);
      assert.equal(r.body.error.code, "validation_failed");
      assert.match(r.body.error.message, /no billing account/);
      assert.equal(stripe.calls.length, 0);
    });

    it("answers 500 internal when Stripe fails", async () => {
      await start();
      stripe.fail("createPortalSession");
      const res = await fetch(srv.url + "/v1/teams/acme/billing-portal", {
        method: "POST",
        headers: { authorization: `Bearer ${USERS.dev.token}` },
      });
      assert.equal(res.status, 500);
      assert.equal((await res.json()).error.code, "internal");
    });
  });

  it("on a deployment with no Stripe configuration, starting answers 503 and reading the plan still works", async () => {
    await srv.close();
    srv = await startTestServer({ now: () => clock });
    const r = await start();
    assert.equal(r.status, 503);
    assert.equal(r.body.error.code, "internal");
    assert.deepEqual((await poll()).body, { plan: "starter", limit: 10, upgrade: null, subscription: null });
  });
});
