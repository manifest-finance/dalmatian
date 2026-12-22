// POST /webhooks/stripe. The handler runs over a fake Stripe
// (test/support/fake-stripe.ts) and each BillingStore: in memory, and against DynamoDB Local when DYNAMODB_ENDPOINT is
// set (as test/billing/store.test.ts does), so persisted actions and cleanup rows go through both; the harness is
// test/support/billing-harness.ts. Events are the fixture payloads in test/fixtures/stripe/events, signed at send time
// with the test secret, or built here where a case needs its own ids. The last block drives the route through
// node:http, so the raw bytes and the contract's bodiless 200 and 400 are covered end to end; it runs on the memory
// store only.
import assert from "node:assert/strict";
import { MAX_FAILED_REFUNDS, NEEDS_OPERATOR_MESSAGE } from "../../src/billing/cleanup.js";
import { stripeSignatureHeader } from "../../src/billing/signature.js";
import { StripeError, StripeHttpClient, type Metadata } from "../../src/billing/stripe.js";
import { createStripeWebhook, RESERVATION_GRACE_MS } from "../../src/billing/webhook.js";
import { MemoryStores } from "../../src/store/memory.js";
import {
  A,
  A1,
  arrangeDuplicateRace,
  arrangePaidCheckout,
  BACKENDS,
  currentBackend,
  endpoint,
  event,
  fixture,
  harness,
  MISSING,
  SECRET,
  subEvent,
  T0,
  takeoverBySubOwn,
  useBackend,
  type Harness,
} from "../support/billing-harness.js";
import { FakeStripe } from "../support/fake-stripe.js";
import { startTestServer } from "../support/server.js";

function webhookSuite() {
  describe("verification and malformed events", () => {
    it("refuses a tampered signature with 400, before reading anything", async () => {
      const h = await harness();
      await arrangePaidCheckout(h);
      const body = fixture("checkout.session.completed");
      const header = stripeSignatureHeader(body, SECRET, Math.floor(T0 / 1000)).replace(/.$/, (c) =>
        c === "0" ? "1" : "0",
      );
      const r = await h.handle(body, header);
      assert.equal(r.status, 400);
      assert.equal(h.stripe.calls.length, 0);
      assert.equal(await h.attempt(A), "pending");
      assert.equal((await h.stores.billing.get("acme")).version, 2);
    });

    it("refuses a body that differs from the signed one", async () => {
      const h = await harness();
      await arrangePaidCheckout(h);
      const body = fixture("checkout.session.completed");
      const header = stripeSignatureHeader(body, SECRET, Math.floor(T0 / 1000));
      const altered = Buffer.from(body.toString("utf8").replace('"paid"', '"unpaid"'));
      assert.equal((await h.handle(altered, header)).status, 400);
      assert.equal(h.stripe.calls.length, 0);
    });

    it("refuses a replayed capture once the signature is older than 300 s, and changes nothing", async () => {
      const h = await harness();
      await arrangePaidCheckout(h);
      const body = fixture("checkout.session.completed");
      const captured = stripeSignatureHeader(body, SECRET, Math.floor(T0 / 1000));
      h.clock.now = T0 + 301_000;
      const r = await h.handle(body, captured);
      assert.deepEqual(r, { status: 400, outcome: "unverified:stale_timestamp" });
      assert.equal(h.stripe.calls.length, 0);
      assert.equal(await h.attempt(A), "pending");
      assert.equal((await h.team()).plan, "starter");
    });

    it("in live mode, answers 500 to a test-mode event before reading anything, so Stripe retries it", async () => {
      const h = await harness({ mode: "live" });
      await arrangePaidCheckout(h);
      const r = await h.send(fixture("checkout.session.completed"));
      assert.deepEqual(r, { status: 500, outcome: "wrong_mode" });
      assert.equal(h.stripe.calls.length, 0);
      assert.equal(await h.attempt(A), "pending");
      assert.equal((await h.stores.billing.get("acme")).version, 2);
      const logged = h.logs.find((l) => l.level === "error");
      assert.deepEqual(logged?.fields, {
        event: JSON.parse(fixture("checkout.session.completed").toString("utf8")).id,
        type: "checkout.session.completed",
        livemode: false,
        mode: "live",
      });
    });

    it("in test mode, refuses a live-mode event and an event that does not say its mode, and handles a test one", async () => {
      const h = await harness({ mode: "test" });
      await arrangePaidCheckout(h);
      const body = JSON.parse(fixture("checkout.session.completed").toString("utf8"));
      const live = Buffer.from(JSON.stringify({ ...body, livemode: true }));
      assert.deepEqual(await h.send(live), { status: 500, outcome: "wrong_mode" });
      const { livemode: _unsaid, ...rest } = body;
      assert.deepEqual(await h.send(Buffer.from(JSON.stringify(rest))), { status: 500, outcome: "wrong_mode" });
      assert.equal(h.stripe.calls.length, 0);
      assert.equal(await h.attempt(A), "pending");
      assert.equal((await h.send(fixture("checkout.session.completed"))).status, 200);
      assert.equal((await h.team()).plan, "pro");
    });

    it("refuses a missing signature and an event signed with another secret", async () => {
      const h = await harness();
      const body = fixture("checkout.session.completed");
      assert.equal((await h.handle(body, undefined)).status, 400);
      const other = stripeSignatureHeader(body, "whsec_someone_else", Math.floor(T0 / 1000));
      assert.equal((await h.handle(body, other)).status, 400);
    });

    it("answers 400 for a verified body that is not a Stripe event", async () => {
      const h = await harness();
      for (const body of ["not json", "[]", "null", '{"id":"evt_1"}', '{"id":"evt_1","type":"x","data":{"object":[]}}'])
        assert.equal((await h.send(Buffer.from(body))).status, 400, body);
      assert.equal(h.stripe.calls.length, 0);
    });

    it("answers 500 when the signing secret cannot be read, so Stripe resends", async () => {
      const stores = new MemoryStores();
      const handle = createStripeWebhook({
        store: stores.billing,
        stripe: async () => new FakeStripe(),
        secret: async () => {
          throw new Error("ParameterNotFound");
        },
        logger: { info: () => {}, error: () => {} },
      });
      assert.equal((await handle(fixture("checkout.session.completed"), "t=1,v1=00")).status, 500);
    });
  });

  describe("subscription sync", () => {
    it("checkout.session.completed for a paid session takes the team over and completes the attempt", async () => {
      const h = await harness();
      await arrangePaidCheckout(h);
      const r = await h.send(fixture("checkout.session.completed"));
      assert.deepEqual(r, { status: 200, outcome: "synced:2d" });
      assert.deepEqual(await h.team(), { plan: "pro", limit: 100 });
      assert.equal(await h.attempt(A), "complete");
      const b = await h.stores.billing.get("acme");
      assert.equal(b.ownerSubscriptionId, "sub_a1");
      assert.equal(b.ownerStatus, "active");
      assert.equal(b.basePlan, "starter");
      assert.equal(b.billingEmail, "payer@example.com");
      assert.equal(b.currentPeriodEnd, 1767808800 * 1000);
      assert.equal(b.cancelsAt, null);
    });

    it("a redelivered event re-syncs to the same state", async () => {
      const h = await harness();
      await arrangePaidCheckout(h);
      await h.send(fixture("checkout.session.completed"));
      const before = await h.stores.billing.get("acme");
      h.clock.now += 60_000;
      const r = await h.send(fixture("checkout.session.completed"));
      assert.deepEqual(r, { status: 200, outcome: "synced:1" });
      const after = await h.stores.billing.get("acme");
      assert.deepEqual({ ...after, version: 0 }, { ...before, version: 0 });
      assert.deepEqual(await h.team(), { plan: "pro", limit: 100 });
      assert.equal(await h.attempt(A), "complete");
      assert.equal(await h.stores.billing.getCleanup("sub_a1"), null);
    });

    it("invoice.paid syncs from parent.subscription_details, and a legacy invoice through the subscription", async () => {
      for (const name of ["invoice.paid", "invoice.paid.legacy"]) {
        const h = await harness();
        await arrangePaidCheckout(h);
        const r = await h.send(fixture(name));
        assert.deepEqual(r, { status: 200, outcome: "synced:2d" }, name);
        assert.equal((await h.team()).plan, "pro", name);
      }
    });

    it("customer.subscription.deleted for the owner returns the team to its base plan", async () => {
      const h = await harness();
      await arrangePaidCheckout(h);
      await h.send(fixture("checkout.session.completed"));
      h.stripe.subscriptions.get("sub_a1")!.status = "canceled";
      const r = await h.send(fixture("customer.subscription.deleted"));
      assert.deepEqual(r, { status: 200, outcome: "synced:1" });
      assert.deepEqual(await h.team(), { plan: "starter", limit: 10 });
      assert.equal((await h.stores.billing.get("acme")).ownerStatus, "canceled");
    });

    describe("a scheduled cancellation", () => {
      const updated = () => subEvent("customer.subscription.updated", "sub_a1", { team: "acme", attempt_id: A });
      const owned = async () => {
        const h = await harness();
        await arrangePaidCheckout(h);
        await h.send(fixture("checkout.session.completed"));
        return h;
      };

      it("a cancel at period end is recorded, and the team keeps the paid plan until then", async () => {
        const h = await owned();
        const sub = h.stripe.subscriptions.get("sub_a1")!;
        sub.cancel_at_period_end = true;
        sub.cancel_at = 1767808800;
        assert.deepEqual(await h.send(updated()), { status: 200, outcome: "synced:1" });
        const b = await h.stores.billing.get("acme");
        assert.equal(b.ownerStatus, "active");
        assert.equal(b.cancelsAt, 1767808800 * 1000);
        assert.equal(b.currentPeriodEnd, 1767808800 * 1000);
        assert.deepEqual(await h.team(), { plan: "pro", limit: 100 });
      });

      it("cancel_at_period_end without cancel_at ends at the period end; cancel_at alone ends then", async () => {
        const h = await owned();
        const sub = h.stripe.subscriptions.get("sub_a1")!;
        sub.cancel_at_period_end = true;
        await h.send(updated());
        assert.equal((await h.stores.billing.get("acme")).cancelsAt, 1767808800 * 1000);
        sub.cancel_at_period_end = false;
        sub.cancel_at = 1767000000;
        await h.send(updated());
        assert.equal((await h.stores.billing.get("acme")).cancelsAt, 1767000000 * 1000);
      });

      it("resuming before the period ends clears it", async () => {
        const h = await owned();
        const sub = h.stripe.subscriptions.get("sub_a1")!;
        sub.cancel_at_period_end = true;
        sub.cancel_at = 1767808800;
        await h.send(updated());
        sub.cancel_at_period_end = false;
        sub.cancel_at = null;
        assert.deepEqual(await h.send(updated()), { status: 200, outcome: "synced:1" });
        const b = await h.stores.billing.get("acme");
        assert.equal(b.cancelsAt, null);
        assert.equal(b.ownerStatus, "active");
        assert.deepEqual(await h.team(), { plan: "pro", limit: 100 });
      });

      it("an immediate cancel (customer.subscription.deleted) returns the team to its base, with nothing scheduled", async () => {
        const h = await owned();
        h.stripe.subscriptions.get("sub_a1")!.status = "canceled";
        assert.deepEqual(await h.send(fixture("customer.subscription.deleted")), { status: 200, outcome: "synced:1" });
        const b = await h.stores.billing.get("acme");
        assert.equal(b.ownerStatus, "canceled");
        assert.equal(b.cancelsAt, null);
        assert.deepEqual(await h.team(), { plan: "starter", limit: 10 });
      });

      it("when the period end is reached, the subscription ends and the team returns to its base", async () => {
        const h = await owned();
        const sub = h.stripe.subscriptions.get("sub_a1")!;
        sub.cancel_at_period_end = true;
        sub.cancel_at = 1767808800;
        await h.send(updated());
        // Stripe ends it at cancel_at and sends customer.subscription.deleted, keeping cancel_at on the object.
        sub.status = "canceled";
        assert.deepEqual(await h.send(fixture("customer.subscription.deleted")), { status: 200, outcome: "synced:1" });
        const b = await h.stores.billing.get("acme");
        assert.equal(b.ownerStatus, "canceled");
        assert.equal(b.cancelsAt, 1767808800 * 1000);
        assert.deepEqual(await h.team(), { plan: "starter", limit: 10 });
      });
    });

    it("syncs Stripe's current state, not the event's: a stale 'completed' for a now-canceled owner downgrades", async () => {
      const h = await harness();
      await arrangePaidCheckout(h);
      await h.send(fixture("checkout.session.completed"));
      h.stripe.subscriptions.get("sub_a1")!.status = "canceled";
      await h.send(fixture("checkout.session.completed"));
      assert.equal((await h.team()).plan, "starter");
    });

    it("a live subscription whose session is unpaid does not take ownership", async () => {
      const h = await harness();
      await arrangePaidCheckout(h);
      h.stripe.sessions.get("cs_test_a1")!.payment_status = "unpaid";
      const r = await h.send(fixture("checkout.session.completed"));
      assert.deepEqual(r, { status: 200, outcome: "synced:2a" });
      assert.equal((await h.team()).plan, "starter");
      assert.equal(await h.attempt(A), "processing");
      assert.equal((await h.stores.billing.get("acme")).ownerSubscriptionId, null);
      assert.ok(h.logs.some((l) => l.level === "error" && String(l.fields.detail).includes("not paid")));
    });

    it("acknowledges events for unknown objects, without metadata or for an unknown team, and changes nothing", async () => {
      const h = await harness();
      const v = (await h.stores.billing.get("acme")).version;
      const cases: [Buffer, string][] = [
        [
          subEvent("customer.subscription.updated", "sub_ghost", { team: "acme", attempt_id: A }),
          "unknown subscription",
        ],
        [subEvent("customer.subscription.updated", "sub_x", {}), "no Dalmatian team in metadata"],
        [
          event("checkout.session.completed", { id: "cs_x", subscription: null, metadata: { team: "acme" } }),
          "names no subscription",
        ],
        [fixture("customer.created"), "not a subscribed event"],
        [fixture("refund.updated.unrelated"), "not a cleanup refund"],
      ];
      h.stripe.addSubscription({ id: "sub_x", status: "active" });
      for (const [body, why] of cases) {
        assert.deepEqual(await h.send(body), { status: 200, outcome: "ignored" }, why);
        assert.ok(
          h.logs.some((l) => l.msg === "stripe webhook ignored" && l.fields.why === why),
          why,
        );
      }
      h.stripe.addSubscription({ id: "sub_nosuch", status: "active", team: "nosuch" });
      assert.deepEqual(await h.send(subEvent("customer.subscription.updated", "sub_nosuch", { team: "nosuch" })), {
        status: 200,
        outcome: "ignored",
      });
      assert.equal((await h.stores.billing.get("acme")).version, v);
      assert.equal((await h.team()).plan, "starter");
    });

    it("ignores a subscription whose own metadata names another team than the event", async () => {
      const h = await harness();
      h.stripe.addSubscription({ id: "sub_other", status: "active", team: "globex" });
      const r = await h.send(subEvent("customer.subscription.updated", "sub_other", { team: "acme" }));
      assert.deepEqual(r, { status: 200, outcome: "ignored" });
      assert.equal((await h.team()).plan, "starter");
    });

    it("answers 500 when Stripe fails, and when every sync try loses its condition", async () => {
      const h = await harness();
      await arrangePaidCheckout(h);
      h.stripe.fail("getSubscription");
      assert.equal((await h.send(fixture("checkout.session.completed"))).status, 500);
      assert.equal((await h.team()).plan, "starter");

      const contended = await harness({
        store: (s) => Object.assign(Object.create(s), { commitSync: async () => "conflict" as const }),
      });
      await arrangePaidCheckout(contended);
      assert.deepEqual(await contended.send(fixture("checkout.session.completed")), {
        status: 500,
        outcome: "contended",
      });
      assert.equal(await contended.attempt(A), "pending");
    });

    it("answers 500 for a price no catalogue plan uses", async () => {
      const h = await harness();
      await arrangePaidCheckout(h);
      h.stripe.subscriptions.get("sub_a1")!.items.data[0].price.lookup_key = "someone_elses_price";
      assert.deepEqual(await h.send(fixture("checkout.session.completed")), { status: 500, outcome: "unknown_price" });
      assert.equal((await h.team()).plan, "starter");
    });

    // A new price for a plan takes its lookup_key over (infra/account/stripe.tf), and Stripe keeps billing a
    // subscription on the old one, whose lookup_key is then null. The plan in the price's metadata still names it.
    it("keeps syncing an owner on a former price of a plan, whose lookup_key has moved to the new price", async () => {
      const h = await harness();
      await arrangePaidCheckout(h);
      assert.deepEqual(await h.send(fixture("checkout.session.completed")), { status: 200, outcome: "synced:2d" });
      const item = h.stripe.subscriptions.get("sub_a1")!.items.data[0];
      item.price = { id: "price_pro_legacy", lookup_key: null, metadata: { lookout_plan: "pro" } };
      item.current_period_end = 1770487200;
      h.clock.now += 60_000;
      assert.deepEqual(await h.send(fixture("checkout.session.completed")), { status: 200, outcome: "synced:1" });
      assert.deepEqual(await h.team(), { plan: "pro", limit: 100 });
      assert.equal((await h.stores.billing.get("acme")).currentPeriodEnd, 1770487200 * 1000);
    });

    it("answers 500 for a price with no lookup_key whose metadata names no plan that can be bought", async () => {
      for (const metadata of [{}, { lookout_plan: "personal" }, { lookout_plan: "nosuch" }] as Metadata[]) {
        const h = await harness();
        await arrangePaidCheckout(h);
        h.stripe.subscriptions.get("sub_a1")!.items.data[0].price = { id: "price_x", lookup_key: null, metadata };
        const why = JSON.stringify(metadata);
        assert.deepEqual(
          await h.send(fixture("checkout.session.completed")),
          { status: 500, outcome: "unknown_price" },
          why,
        );
        assert.equal((await h.team()).plan, "starter", why);
      }
    });
  });

  describe("follow-up actions after a takeover", () => {
    it("cancels a previous owner that is unpaid, with no refund", async () => {
      const h = await harness();
      await arrangePaidCheckout(h);
      await h.send(fixture("checkout.session.completed"));
      h.stripe.subscriptions.get("sub_a1")!.status = "unpaid";
      await h.send(subEvent("customer.subscription.updated", "sub_a1", { team: "acme", attempt_id: A }));
      assert.equal((await h.team()).plan, "starter");
      h.stripe.addSession({ id: "cs_b", subscription: "sub_b", invoice: "in_b", metadata: { team: "acme" } });
      h.stripe.addSubscription({ id: "sub_b", status: "active", team: "acme", attemptId: MISSING });
      h.stripe.addInvoice("in_b", "pi_b", 4900);
      const r = await h.send(subEvent("customer.subscription.created", "sub_b", { team: "acme" }));
      assert.deepEqual(r, { status: 200, outcome: "synced:2d" });
      assert.equal(h.stripe.subscriptions.get("sub_a1")!.status, "canceled");
      assert.equal(h.stripe.count("createRefund"), 0);
      assert.deepEqual((await h.stores.billing.get("acme")).pendingActions, []);
      assert.equal((await h.team()).plan, "pro");
    });

    it("expires the superseded attempt's open session", async () => {
      const h = await harness();
      await arrangeDuplicateRace(h);
      h.stripe.sessions.get("cs_1")!.status = "open";
      h.stripe.sessions.get("cs_1")!.subscription = null;
      const r = await h.send(takeoverBySubOwn());
      assert.deepEqual(r, { status: 200, outcome: "synced:2d" });
      assert.equal(h.stripe.sessions.get("cs_1")!.status, "expired");
      assert.equal(await h.attempt(A1), "expired");
      assert.deepEqual((await h.stores.billing.get("acme")).pendingActions, []);
    });

    it("abandons a stale reservation that has no session, and waits on a young one", async () => {
      const h = await harness();
      await h.stores.billing.setCustomer("acme", "cus_acme");
      const v = (await h.stores.billing.get("acme")).version;
      await h.stores.billing.reserve(
        { id: A1, team: "acme", plan: "pro", request: {}, reservedAt: T0, createdBy: "user:user_1" },
        v,
      );
      h.stripe.addSession({ id: "cs_own", subscription: "sub_own", invoice: "in_own", metadata: { team: "acme" } });
      h.stripe.addSubscription({ id: "sub_own", status: "active", team: "acme", attemptId: MISSING });
      h.stripe.addInvoice("in_own", "pi_own", 4900);

      // Within the grace period the route may still be creating the session: the action stays pending, and 500 asks
      // Stripe to resend.
      h.clock.now = T0 + RESERVATION_GRACE_MS / 2;
      assert.deepEqual(await h.send(takeoverBySubOwn()), { status: 500, outcome: "retry_later" });
      assert.equal((await h.team()).plan, "pro");
      assert.equal((await h.stores.billing.get("acme")).pendingActions.length, 1);

      h.clock.now = T0 + RESERVATION_GRACE_MS + 1000;
      assert.deepEqual(await h.send(takeoverBySubOwn()), { status: 200, outcome: "synced:1" });
      assert.equal(await h.attempt(A1), "abandoned");
      assert.deepEqual((await h.stores.billing.get("acme")).pendingActions, []);
    });
  });

  describe("duplicates", () => {
    it("an expiry that loses to payment marks the attempt duplicate, cancels it and refunds its first payment", async () => {
      const h = await harness();
      await arrangeDuplicateRace(h);
      const r = await h.send(takeoverBySubOwn());
      assert.deepEqual(r, { status: 200, outcome: "synced:2d" });
      assert.deepEqual(await h.team(), { plan: "pro", limit: 100 });
      const b = await h.stores.billing.get("acme");
      assert.equal(b.ownerSubscriptionId, "sub_own");
      assert.deepEqual(b.pendingActions, []);
      assert.equal(await h.attempt(A1), "duplicate");
      const c = (await h.stores.billing.getCleanup("sub_dup"))!;
      assert.equal(c.state, "done");
      assert.equal(c.canceled, true);
      assert.equal(c.refunded, true);
      assert.deepEqual([c.invoiceId, c.paymentIntentId, c.amount], ["in_dup", "pi_dup", 4900]);
      assert.equal(h.stripe.subscriptions.get("sub_dup")!.status, "canceled");
      const refund = h.stripe.calls.find((x) => x.method === "createRefund")!;
      assert.deepEqual(refund.args, [
        { paymentIntentId: "pi_dup", amount: 4900, metadata: { cleanup: "sub_dup" } },
        "dup-refund-sub_dup-0",
      ]);
      // The owner was never touched.
      assert.equal(h.stripe.subscriptions.get("sub_own")!.status, "active");
    });

    it("a cancel that succeeds and a refund that fails keep the row open and answer 500; the retry finishes it", async () => {
      const h = await harness();
      await arrangeDuplicateRace(h);
      h.stripe.fail("createRefund");
      assert.equal((await h.send(takeoverBySubOwn())).status, 500);
      let c = (await h.stores.billing.getCleanup("sub_dup"))!;
      assert.equal(c.state, "open");
      assert.equal(c.canceled, true);
      assert.equal(c.failures, 1);
      assert.match(c.lastError ?? "", /createRefund failed/);
      assert.equal(h.stripe.subscriptions.get("sub_dup")!.status, "canceled");
      assert.equal((await h.team()).plan, "pro");

      // Stripe resends an event for the duplicate: step 1 of the sync resumes the cleanup, whatever S's status.
      const r = await h.send(subEvent("customer.subscription.deleted", "sub_dup", { team: "acme", attempt_id: A1 }));
      assert.deepEqual(r, { status: 200, outcome: "synced:2c" });
      c = (await h.stores.billing.getCleanup("sub_dup"))!;
      assert.equal(c.state, "done");
      assert.equal(h.stripe.count("cancelSubscription"), 1);
      assert.equal(h.stripe.count("createRefund"), 2);
      assert.equal([...h.stripe.refunds.values()].filter((x) => x.status === "succeeded").length, 1);
      assert.deepEqual((await h.stores.billing.get("acme")).pendingActions, []);
      assert.equal((await h.team()).plan, "pro");
    });

    it("a pending refund keeps the row open until refund.updated reports it succeeded", async () => {
      const h = await harness();
      await arrangeDuplicateRace(h);
      h.stripe.newRefundStatus = "pending";
      assert.equal((await h.send(takeoverBySubOwn())).status, 200);
      let c = (await h.stores.billing.getCleanup("sub_dup"))!;
      assert.equal(c.state, "open");
      assert.deepEqual(c.refundIds, ["re_fake_0"]);

      // Another resume while it is in flight creates nothing.
      await h.send(subEvent("customer.subscription.updated", "sub_dup", { team: "acme", attempt_id: A1 }));
      assert.equal(h.stripe.count("createRefund"), 1);

      h.stripe.setRefundStatus("re_fake_0", "succeeded");
      const r = await h.send(
        event("refund.updated", {
          id: "re_fake_0",
          object: "refund",
          status: "succeeded",
          metadata: { cleanup: "sub_dup" },
        }),
      );
      assert.deepEqual(r, { status: 200, outcome: "cleanup:done" });
      c = (await h.stores.billing.getCleanup("sub_dup"))!;
      assert.equal(c.state, "done");
      assert.equal(c.refunded, true);
    });

    it("a refund that fails after the row is done reopens it, and a new refund is made under the next key", async () => {
      const h = await harness();
      await arrangeDuplicateRace(h);
      await h.send(takeoverBySubOwn());
      assert.equal((await h.stores.billing.getCleanup("sub_dup"))!.state, "done");

      h.clock.now = T0 + 10 * 24 * 3600_000;
      h.stripe.setRefundStatus("re_fake_0", "failed");
      const r = await h.send(fixture("refund.failed"));
      assert.deepEqual(r, { status: 200, outcome: "cleanup:done" });
      const c = (await h.stores.billing.getCleanup("sub_dup"))!;
      assert.equal(c.state, "done");
      assert.equal(c.reopenedAt, h.clock.now);
      assert.deepEqual(c.refundIds, ["re_fake_0", "re_fake_1"]);
      const keys = h.stripe.calls.filter((x) => x.method === "createRefund").map((x) => x.args[1]);
      assert.deepEqual(keys, ["dup-refund-sub_dup-0", "dup-refund-sub_dup-1"]);
      assert.ok(h.logs.some((l) => l.level === "error" && l.msg.includes("reopened")));
    });

    it("a refund that keeps failing after it succeeds is replaced below the cap, then the row needs an operator", async () => {
      // Stripe's 4000000000005126 card: every refund succeeds, then fails asynchronously.
      const h = await harness();
      await arrangeDuplicateRace(h);
      await h.send(takeoverBySubOwn());
      assert.equal((await h.stores.billing.getCleanup("sub_dup"))!.state, "done");
      const failLatest = (n: number) => h.stripe.setRefundStatus(`re_fake_${n}`, "failed");

      // Below the cap each failure reopens the row and a replacement refund is made under the next key.
      for (let n = 0; n < MAX_FAILED_REFUNDS - 1; n++) {
        failLatest(n);
        assert.deepEqual(await h.send(fixture("refund.failed")), { status: 200, outcome: "cleanup:done" }, `${n}`);
        assert.equal(h.stripe.count("createRefund"), n + 2);
      }

      // The failure that reaches the cap makes no refund and leaves the row in its terminal state.
      failLatest(MAX_FAILED_REFUNDS - 1);
      const r = await h.send(fixture("refund.failed"));
      assert.deepEqual(r, { status: 200, outcome: "cleanup:needs_operator" });
      assert.equal(h.stripe.count("createRefund"), MAX_FAILED_REFUNDS);
      const keys = h.stripe.calls.filter((x) => x.method === "createRefund").map((x) => x.args[1]);
      assert.deepEqual(
        keys,
        Array.from({ length: MAX_FAILED_REFUNDS }, (_, n) => `dup-refund-sub_dup-${n}`),
      );
      const c = (await h.stores.billing.getCleanup("sub_dup"))!;
      assert.equal(c.state, "needs_operator");
      assert.equal(c.refunded, false);
      assert.match(c.lastError ?? "", /3 refunds of this cleanup failed/);
      const page = h.logs.filter((l) => l.msg === NEEDS_OPERATOR_MESSAGE);
      assert.equal(page.length, 1);
      assert.equal(page[0].level, "error");
      assert.equal(page[0].fields.subscription, "sub_dup");
      assert.equal(page[0].fields.cap, MAX_FAILED_REFUNDS);

      // Terminal: later refund events and syncs of the duplicate acknowledge it and never refund again.
      assert.deepEqual(await h.send(fixture("refund.failed")), { status: 200, outcome: "cleanup:needs_operator" });
      assert.equal(
        (await h.send(subEvent("customer.subscription.deleted", "sub_dup", { team: "acme", attempt_id: A1 }))).status,
        200,
      );
      assert.equal(h.stripe.count("createRefund"), MAX_FAILED_REFUNDS);
      assert.deepEqual(await h.stores.billing.getCleanup("sub_dup"), c);
      assert.equal(h.logs.filter((l) => l.msg === NEEDS_OPERATOR_MESSAGE).length, 1);
    });

    it("a refund.failed whose refunds still total the amount does not reopen the row", async () => {
      const h = await harness();
      await arrangeDuplicateRace(h);
      await h.send(takeoverBySubOwn());
      const before = (await h.stores.billing.getCleanup("sub_dup"))!;
      assert.deepEqual(await h.send(fixture("refund.failed")), { status: 200, outcome: "cleanup:done" });
      assert.deepEqual(await h.stores.billing.getCleanup("sub_dup"), before);
    });

    it("an unrelated partial refund on the same payment does not count toward the cleanup", async () => {
      const h = await harness();
      await arrangeDuplicateRace(h);
      h.stripe.addRefund({ id: "re_support_1", amount: 1000, status: "succeeded", payment_intent: "pi_dup" });
      await h.send(takeoverBySubOwn());
      const refund = h.stripe.calls.find((x) => x.method === "createRefund")!;
      assert.equal((refund.args[0] as { amount: number }).amount, 4900);
      assert.deepEqual((await h.stores.billing.getCleanup("sub_dup"))!.refundIds, ["re_fake_0"]);
    });

    it("acknowledges a refund event for a cleanup that does not exist", async () => {
      const h = await harness();
      assert.deepEqual(await h.send(fixture("refund.failed")), { status: 200, outcome: "ignored" });
    });
  });

  describe("checkout.session.expired", () => {
    it("moves the attempt from pending to expired, once", async () => {
      const h = await harness();
      await h.pending(A, "cs_test_a1");
      assert.deepEqual(await h.send(fixture("checkout.session.expired")), { status: 200, outcome: "expired" });
      assert.equal(await h.attempt(A), "expired");
      assert.deepEqual(await h.send(fixture("checkout.session.expired")), {
        status: 200,
        outcome: "attempt already expired",
      });
      assert.equal(h.stripe.calls.length, 0);
    });

    it("leaves a paid attempt and another session's attempt alone, and ignores unknown attempts", async () => {
      const h = await harness();
      await arrangePaidCheckout(h);
      await h.send(fixture("checkout.session.completed"));
      assert.equal((await h.send(fixture("checkout.session.expired"))).outcome, "attempt already complete");
      assert.equal(await h.attempt(A), "complete");

      const g = await harness();
      await g.pending(A, "cs_some_other_session");
      assert.equal((await g.send(fixture("checkout.session.expired"))).outcome, "ignored");
      assert.equal(await g.attempt(A), "pending");

      const e = await harness();
      assert.equal((await e.send(fixture("checkout.session.expired"))).outcome, "ignored");
      const noMeta = event("checkout.session.expired", { id: "cs_z", metadata: {} });
      assert.equal((await e.send(noMeta)).outcome, "ignored");
    });
  });

  describe("review regressions", () => {
    /** Makes the next getSubscription of `id` alone fail with a Stripe 500; other subscriptions read normally. */
    const failOnce = (h: Harness, id: string) => {
      const real = h.stripe.getSubscription.bind(h.stripe);
      let armed = true;
      h.stripe.getSubscription = async (sub: string) => {
        if (armed && sub === id) {
          armed = false;
          throw new StripeError(500, null, `fake stripe: getSubscription ${sub} failed`);
        }
        return real(sub);
      };
    };
    const succeededRefunds = (h: Harness) => [...h.stripe.refunds.values()].filter((r) => r.status === "succeeded");

    it("an owner that ended in Stripe before its own event arrives is not live: a paid replacement takes over", async () => {
      const h = await harness();
      await arrangePaidCheckout(h);
      assert.equal((await h.send(fixture("checkout.session.completed"))).outcome, "synced:2d");
      // sub_a1 ends in Stripe, but its customer.subscription.deleted is delayed behind the replacement's events.
      h.stripe.subscriptions.get("sub_a1")!.status = "canceled";
      h.stripe.addSession({ id: "cs_b", subscription: "sub_b", invoice: "in_b", metadata: { team: "acme" } });
      h.stripe.addSubscription({ id: "sub_b", status: "active", team: "acme", attemptId: MISSING });
      h.stripe.addInvoice("in_b", "pi_b", 4900);

      const r = await h.send(subEvent("customer.subscription.created", "sub_b", { team: "acme", attempt_id: MISSING }));
      assert.deepEqual(r, { status: 200, outcome: "synced:2d" });
      let b = await h.stores.billing.get("acme");
      assert.equal(b.ownerSubscriptionId, "sub_b");
      // The base stays the one recorded when sub_a1 took over, not sub_a1's plan, which the team still had.
      assert.deepEqual([b.basePlan, b.baseLimit], ["starter", 10]);
      assert.deepEqual(await h.team(), { plan: "pro", limit: 100 });

      // The delayed deletion of sub_a1 now arrives: it is not the owner, so it changes nothing.
      assert.deepEqual(await h.send(fixture("customer.subscription.deleted")), { status: 200, outcome: "synced:2c" });
      b = await h.stores.billing.get("acme");
      assert.equal(b.ownerSubscriptionId, "sub_b");
      assert.deepEqual(await h.team(), { plan: "pro", limit: 100 });
      assert.equal(await h.stores.billing.getCleanup("sub_b"), null);
      assert.equal(h.stripe.subscriptions.get("sub_b")!.status, "active");
      assert.equal(h.stripe.count("cancelSubscription"), 0);
      assert.equal(h.stripe.count("createRefund"), 0);

      // And when sub_b ends, the team returns to the base it had before either subscription.
      h.stripe.subscriptions.get("sub_b")!.status = "canceled";
      await h.send(subEvent("customer.subscription.deleted", "sub_b", { team: "acme", attempt_id: MISSING }));
      assert.deepEqual(await h.team(), { plan: "starter", limit: 10 });
    });

    it("a duplicate whose first payment is unreadable at first is refunded once the payment can be read", async () => {
      const h = await harness();
      await arrangeDuplicateRace(h);
      h.stripe.addInvoice("in_dup", null, 4900); // the invoice's payments are not readable yet
      assert.equal((await h.send(takeoverBySubOwn())).status, 500);
      let c = (await h.stores.billing.getCleanup("sub_dup"))!;
      assert.equal(c.state, "open");
      assert.equal(c.canceled, true);
      assert.equal(c.paymentIntentId, null);
      assert.ok(c.lastError);
      assert.equal(h.stripe.count("createRefund"), 0);

      h.stripe.addInvoice("in_dup", "pi_dup", 4900);
      const dupEvent = subEvent("customer.subscription.deleted", "sub_dup", { team: "acme", attempt_id: A1 });
      assert.deepEqual(await h.send(dupEvent), { status: 200, outcome: "synced:2c" });
      c = (await h.stores.billing.getCleanup("sub_dup"))!;
      assert.equal(c.state, "done");
      assert.deepEqual([c.invoiceId, c.paymentIntentId, c.amount], ["in_dup", "pi_dup", 4900]);
      // Replayed again: still exactly one refund, of the first payment.
      assert.equal((await h.send(dupEvent)).status, 200);
      assert.equal(h.stripe.count("createRefund"), 1);
      assert.deepEqual(
        succeededRefunds(h).map((r) => [r.payment_intent, r.amount]),
        [["pi_dup", 4900]],
      );
      assert.equal(h.stripe.subscriptions.get("sub_own")!.status, "active");
    });

    it("a renewal is never taken for a duplicate's first payment", async () => {
      const h = await harness();
      await arrangeDuplicateRace(h);
      // The session names no invoice, and the subscription's latest invoice is a renewal.
      h.stripe.addSession({
        id: "cs_1",
        subscription: "sub_dup",
        invoice: null,
        metadata: { team: "acme", attempt_id: A1 },
      });
      h.stripe.addSubscription({
        id: "sub_dup",
        status: "active",
        team: "acme",
        attemptId: A1,
        latestInvoice: "in_renew",
      });
      h.stripe.addInvoice("in_renew", "pi_renew", 4900, "subscription_cycle");
      assert.equal((await h.send(takeoverBySubOwn())).status, 500);
      const dupEvent = subEvent("customer.subscription.deleted", "sub_dup", { team: "acme", attempt_id: A1 });
      assert.equal((await h.send(dupEvent)).status, 500);
      const c = (await h.stores.billing.getCleanup("sub_dup"))!;
      assert.equal(c.state, "open");
      assert.deepEqual([c.invoiceId, c.paymentIntentId, c.amount], [null, null, null]);
      assert.match(c.lastError ?? "", /cannot be resolved yet/);
      assert.equal(h.stripe.count("createRefund"), 0);
      assert.ok(!h.stripe.calls.some((x) => x.method === "listRefunds" && x.args[0] === "pi_renew"));
    });

    it("an owner recorded unpaid that has recovered in Stripe keeps the team: a paid replacement is the duplicate", async () => {
      const h = await harness();
      await arrangePaidCheckout(h);
      assert.equal((await h.send(fixture("checkout.session.completed"))).outcome, "synced:2d");
      const aEvent = subEvent("customer.subscription.updated", "sub_a1", { team: "acme", attempt_id: A });
      h.stripe.subscriptions.get("sub_a1")!.status = "unpaid";
      assert.deepEqual(await h.send(aEvent), { status: 200, outcome: "synced:1" });
      assert.equal((await h.stores.billing.get("acme")).ownerStatus, "unpaid");
      // sub_a1's outstanding invoice is settled, but its recovery event is delayed behind a paid replacement's.
      h.stripe.subscriptions.get("sub_a1")!.status = "active";
      h.stripe.addSession({ id: "cs_b", subscription: "sub_b", invoice: "in_b", metadata: { team: "acme" } });
      h.stripe.addSubscription({ id: "sub_b", status: "active", team: "acme", attemptId: MISSING });
      h.stripe.addInvoice("in_b", "pi_b", 4900);

      const r = await h.send(subEvent("customer.subscription.created", "sub_b", { team: "acme", attempt_id: MISSING }));
      assert.deepEqual(r, { status: 200, outcome: "synced:2e" });
      const b = await h.stores.billing.get("acme");
      assert.equal(b.ownerSubscriptionId, "sub_a1");
      assert.deepEqual(b.pendingActions, []);
      assert.equal(h.stripe.subscriptions.get("sub_a1")!.status, "active");
      assert.equal((await h.stores.billing.getCleanup("sub_b"))!.state, "done");
      assert.deepEqual(
        h.stripe.calls.filter((x) => x.method === "cancelSubscription").map((x) => x.args[0]),
        ["sub_b"],
      );
      assert.deepEqual(
        succeededRefunds(h).map((x) => [x.payment_intent, x.amount]),
        [["pi_b", 4900]],
      );

      // The delayed recovery event restores sub_a1's plan.
      assert.deepEqual(await h.send(aEvent), { status: 200, outcome: "synced:1" });
      assert.equal((await h.stores.billing.get("acme")).ownerStatus, "active");
      assert.deepEqual(await h.team(), { plan: "pro", limit: 100 });
    });

    it("a first invoice identified before its payment is readable is kept, and refunded once after latest_invoice moves on", async () => {
      const h = await harness();
      await arrangeDuplicateRace(h);
      // The session names no invoice; the subscription's latest invoice is its first, not yet readable as paid.
      h.stripe.addSession({
        id: "cs_1",
        subscription: "sub_dup",
        invoice: null,
        metadata: { team: "acme", attempt_id: A1 },
      });
      h.stripe.addSubscription({
        id: "sub_dup",
        status: "active",
        team: "acme",
        attemptId: A1,
        latestInvoice: "in_dup",
      });
      h.stripe.addInvoice("in_dup", null, 4900);
      h.stripe.fail("cancelSubscription");
      assert.equal((await h.send(takeoverBySubOwn())).status, 500);
      let c = (await h.stores.billing.getCleanup("sub_dup"))!;
      assert.equal(c.state, "open");
      assert.equal(c.invoiceId, "in_dup");

      // Before the retry, a renewal becomes the latest invoice and the first invoice's payment becomes readable.
      h.stripe.subscriptions.get("sub_dup")!.latest_invoice = "in_renew";
      h.stripe.addInvoice("in_renew", "pi_renew", 4900, "subscription_cycle");
      h.stripe.addInvoice("in_dup", "pi_dup", 4900);
      const dupEvent = subEvent("customer.subscription.deleted", "sub_dup", { team: "acme", attempt_id: A1 });
      assert.equal((await h.send(dupEvent)).status, 200);
      assert.equal((await h.send(dupEvent)).status, 200);
      c = (await h.stores.billing.getCleanup("sub_dup"))!;
      assert.equal(c.state, "done");
      assert.deepEqual([c.invoiceId, c.paymentIntentId, c.amount], ["in_dup", "pi_dup", 4900]);
      assert.equal(h.stripe.count("createRefund"), 1);
      assert.deepEqual(
        succeededRefunds(h).map((x) => [x.payment_intent, x.amount]),
        [["pi_dup", 4900]],
      );
      assert.ok(!h.stripe.calls.some((x) => x.method === "listRefunds" && x.args[0] === "pi_renew"));
    });

    it("a retried takeover finishes the superseded session's sync when the first run failed before it committed", async () => {
      const h = await harness();
      await arrangeDuplicateRace(h);
      failOnce(h, "sub_dup");
      assert.deepEqual(await h.send(takeoverBySubOwn()), { status: 500, outcome: "retry_later" });
      assert.equal(await h.attempt(A1), "processing");
      assert.equal((await h.stores.billing.get("acme")).pendingActions.length, 1);

      // Only the takeover's event is replayed; sub_dup's own events never arrive.
      assert.deepEqual(await h.send(takeoverBySubOwn()), { status: 200, outcome: "synced:1" });
      assert.equal(await h.attempt(A1), "duplicate");
      const c = (await h.stores.billing.getCleanup("sub_dup"))!;
      assert.equal(c.state, "done");
      assert.equal(h.stripe.subscriptions.get("sub_dup")!.status, "canceled");
      assert.deepEqual(
        succeededRefunds(h).map((r) => [r.payment_intent, r.amount]),
        [["pi_dup", 4900]],
      );
      assert.deepEqual((await h.stores.billing.get("acme")).pendingActions, []);
      assert.equal(h.stripe.subscriptions.get("sub_own")!.status, "active");
    });

    it("a retried takeover resumes the superseded session's cleanup when the first run failed after it committed", async () => {
      const h = await harness();
      await arrangeDuplicateRace(h);
      h.stripe.fail("createRefund");
      assert.equal((await h.send(takeoverBySubOwn())).status, 500);
      assert.equal(await h.attempt(A1), "duplicate");
      assert.equal((await h.stores.billing.getCleanup("sub_dup"))!.state, "open");
      assert.equal((await h.stores.billing.get("acme")).pendingActions.length, 1);

      assert.deepEqual(await h.send(takeoverBySubOwn()), { status: 200, outcome: "synced:1" });
      assert.equal((await h.stores.billing.getCleanup("sub_dup"))!.state, "done");
      assert.equal(succeededRefunds(h).length, 1);
      assert.deepEqual((await h.stores.billing.get("acme")).pendingActions, []);
    });

    it("Stripe's error text, which can describe the key, reaches neither the logs, the answer nor last_error", async () => {
      const h = await harness();
      await arrangeDuplicateRace(h);
      h.stripe.fail("createRefund");
      assert.equal((await h.send(takeoverBySubOwn())).status, 500);
      const MARKER = "rk_test_CANARY0123456789";
      const http = new StripeHttpClient({
        apiKey: async () => "rk_test_key",
        baseUrl: "https://stripe.test/",
        fetch: (async () =>
          new Response(
            JSON.stringify({
              error: { type: "invalid_request_error", message: `Invalid API Key provided: ${MARKER}` },
            }),
            { status: 401, headers: { "request-id": "req_canary1" } },
          )) as unknown as typeof fetch,
      });
      h.useStripe(http);
      h.logs.length = 0;
      const r = await h.send(subEvent("customer.subscription.updated", "sub_dup", { team: "acme", attempt_id: A1 }));
      assert.equal(r.status, 500);
      const c = (await h.stores.billing.getCleanup("sub_dup"))!;
      for (const where of [JSON.stringify(h.logs), JSON.stringify(r), c.lastError ?? ""])
        assert.ok(!where.includes(MARKER) && !where.includes("Invalid API Key"), where);
      // What is kept still diagnoses it: the status, Stripe's error type and the request ID.
      assert.match(c.lastError ?? "", /401 invalid_request_error req_canary1/);
    });

    it("a refund answered with a cached 500 is retried under the same key only, and the row stays open", async () => {
      const h = await harness();
      await arrangeDuplicateRace(h);
      const keys: string[] = [];
      h.stripe.createRefund = async (_p, key) => {
        keys.push(key);
        throw new StripeError(500, null, "fake stripe: cached 500");
      };
      assert.equal((await h.send(takeoverBySubOwn())).status, 500);
      const dupEvent = subEvent("customer.subscription.updated", "sub_dup", { team: "acme", attempt_id: A1 });
      for (let i = 0; i < 4; i++) assert.equal((await h.send(dupEvent)).status, 500);
      assert.deepEqual([...new Set(keys)], ["dup-refund-sub_dup-0"]);
      const c = (await h.stores.billing.getCleanup("sub_dup"))!;
      assert.equal(c.state, "open");
      assert.equal(c.failures, 5);
      assert.equal(h.stripe.refunds.size, 0);
    });

    it("a refund whose 500 hid a successful refund is found on the next resume, and never refunded again", async () => {
      const h = await harness();
      await arrangeDuplicateRace(h);
      const real = h.stripe.createRefund.bind(h.stripe);
      let first = true;
      h.stripe.createRefund = async (p, key) => {
        const refund = await real(p, key);
        if (first) {
          first = false;
          throw new StripeError(500, null, "fake stripe: 500 after the refund was made");
        }
        return refund;
      };
      assert.equal((await h.send(takeoverBySubOwn())).status, 500);
      const dupEvent = subEvent("customer.subscription.updated", "sub_dup", { team: "acme", attempt_id: A1 });
      assert.deepEqual(await h.send(dupEvent), { status: 200, outcome: "synced:2c" });
      assert.equal((await h.stores.billing.getCleanup("sub_dup"))!.state, "done");
      assert.equal(h.stripe.count("createRefund"), 1);
      assert.equal(succeededRefunds(h).length, 1);
    });
  });

  describe("over HTTP", function () {
    before(function () {
      if (currentBackend().name !== "memory") this.skip();
    });
    it("verifies the exact bytes received and answers 200 and 400 with no body", async () => {
      const h = await harness();
      await arrangePaidCheckout(h);
      const srv = await startTestServer({ stripeWebhook: h.handle, now: () => h.clock.now });
      try {
        // Non-ASCII and unusual spacing: any re-encoding on the way in would break the signature.
        const body = Buffer.from(
          fixture("checkout.session.completed")
            .toString("utf8")
            .replace('"acme"', '"acme"  ')
            .replace("{", '{"note":"café — ✓",'),
        );
        const header = stripeSignatureHeader(body, SECRET, Math.floor(h.clock.now / 1000));
        const post = (b: Buffer, sig: string) =>
          fetch(srv.url + "/webhooks/stripe", {
            method: "POST",
            headers: { "content-type": "application/json; charset=utf-8", "stripe-signature": sig },
            body: new Uint8Array(b),
          });
        let res = await post(body, header);
        assert.equal(res.status, 200);
        assert.equal(await res.text(), "");
        assert.equal((await h.team()).plan, "pro");

        res = await post(Buffer.from(body.toString("utf8").replace("café", "cafe")), header);
        assert.equal(res.status, 400);
        assert.equal(await res.text(), "");

        res = await post(Buffer.alloc(1024 * 1024 + 10, 0x20), header);
        assert.equal(res.status, 400);
        assert.ok(srv.seen.has("POST /webhooks/stripe 200"));
        assert.ok(srv.seen.has("POST /webhooks/stripe 400"));
      } finally {
        await srv.close();
      }
    });

    it("answers 500 with an error body when the deployment has no Stripe configuration", async () => {
      const srv = await startTestServer();
      try {
        const res = await fetch(srv.url + "/webhooks/stripe", { method: "POST", body: "{}" });
        assert.equal(res.status, 500);
        assert.equal(((await res.json()) as { error: { code: string } }).error.code, "internal");
      } finally {
        await srv.close();
      }
    });

    it("answers 500 through the route when the handler asks Stripe to retry", async () => {
      const h = await harness();
      await arrangePaidCheckout(h);
      h.stripe.fail("getSubscription");
      const srv = await startTestServer({ stripeWebhook: h.handle });
      try {
        const body = fixture("checkout.session.completed");
        const res = await fetch(srv.url + "/webhooks/stripe", {
          method: "POST",
          headers: { "stripe-signature": stripeSignatureHeader(body, SECRET, Math.floor(T0 / 1000)) },
          body: new Uint8Array(body),
        });
        assert.equal(res.status, 500);
        assert.equal(((await res.json()) as { error: { code: string } }).error.code, "internal");
      } finally {
        await srv.close();
      }
    });
  });
}

for (const b of BACKENDS) {
  describe(`stripe webhook (${b.name})`, function () {
    before(function () {
      if (b.name !== "memory" && !endpoint) {
        console.log("    DYNAMODB_ENDPOINT is not set; skipping the DynamoDB webhook tests");
        this.skip();
      }
      useBackend(b);
    });
    webhookSuite();
  });
}
