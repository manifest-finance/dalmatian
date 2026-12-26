// The plan catalogue and the ownership rule (src/domain/plans.ts, src/domain/billing.ts decideSync). Pure:
// the store tests (test/billing/store.test.ts) cover the conditional writes that commit these decisions.
import assert from "node:assert/strict";
import {
  decideSync,
  emptyBilling,
  ROUTE_TRANSITIONS,
  SYNC_TRANSITIONS,
  TERMINAL_STATES,
  UnknownPriceError,
  type Attempt,
  type AttemptState,
  type BillingRecord,
  type SubscriptionSnapshot,
  type SubscriptionStatus,
  type SyncInput,
} from "../../src/domain/billing.js";
import { paidPlan, planForLookupKey, PLANS } from "../../src/domain/plans.js";
import { personalTeam } from "../../src/domain/personal.js";

const NOW = Date.parse("2026-12-07T19:00:00Z");
const PRO = paidPlan("pro")!;

const sub = (patch: Partial<SubscriptionSnapshot> = {}): SubscriptionSnapshot => ({
  id: "sub_S",
  status: "active",
  lookupKey: PRO.lookupKey,
  pricePlan: "pro",
  attemptId: "upg_aaaaaaaaaaaaaaaa",
  paymentStatus: "paid",
  currentPeriodEnd: NOW + 30 * 86400_000,
  cancelsAt: null,
  billingEmail: "payer@example.com",
  firstInvoice: { id: "in_1", paymentIntentId: "pi_1", amount: 4900 },
  ...patch,
});

const attempt = (state: AttemptState, id = "upg_aaaaaaaaaaaaaaaa"): Attempt => ({
  id,
  team: "acme",
  state,
  plan: "pro",
  request: {},
  sessionId: "cs_" + id,
  url: "https://checkout.stripe.com/c/pay/cs_x",
  expiresAt: NOW + 3600_000,
  subscriptionId: null,
  reservedAt: NOW - 60_000,
  createdBy: "user:1",
  updatedAt: NOW - 60_000,
  ttl: null,
});

const owned = (status: SubscriptionStatus, patch: Partial<BillingRecord> = {}): BillingRecord => ({
  ...emptyBilling("acme"),
  customerId: "cus_1",
  ownerSubscriptionId: "sub_O",
  ownerStatus: status,
  plan: "pro",
  basePlan: "personal",
  baseLimit: 10,
  version: 7,
  ...patch,
});

const input = (patch: Partial<SyncInput> = {}): SyncInput => ({
  billing: { ...emptyBilling("acme"), customerId: "cus_1", version: 3 },
  team: { plan: "personal", limit: 10 },
  sub: sub(),
  attempt: attempt("pending"),
  current: attempt("pending"),
  cleanupExists: false,
  now: NOW,
  ...patch,
});

describe("billing: plan catalogue", () => {
  it("maps a paid plan to its lookup key and back, and has no price for the personal plan", () => {
    assert.equal(planForLookupKey("lookout_pro_monthly")?.id, "pro");
    assert.equal(paidPlan("personal"), null);
    assert.equal(paidPlan("nope"), null);
    assert.equal(planForLookupKey("nope"), null);
    assert.equal(new Set(PLANS.map((p) => p.id)).size, PLANS.length);
  });

  it("gives a new personal team the catalogue's personal plan", () => {
    const t = personalTeam("user_1");
    assert.deepEqual([t.plan, t.limit], ["personal", PLANS.find((p) => p.id === "personal")!.limit]);
  });
});

describe("billing: transition table", () => {
  it("never leaves a terminal state", () => {
    for (const [from] of [...ROUTE_TRANSITIONS, ...SYNC_TRANSITIONS]) assert.ok(!TERMINAL_STATES.has(from), from);
  });
});

describe("billing: ownership rule", () => {
  describe("1. S is the owner", () => {
    for (const status of ["canceled", "incomplete_expired"] as const) {
      it(`1. an owner that is ${status} leaves no billing email, and no later sync of it brings one back`, () => {
        const d = decideSync(input({ billing: owned("active"), sub: sub({ id: "sub_O", status }) }));
        assert.equal(d.case, "1");
        assert.equal(d.billing.billingEmail, null);
        const late = decideSync(input({ billing: d.billing, sub: sub({ id: "sub_O", status }) }));
        assert.equal(late.billing.billingEmail, null);
      });
    }

    for (const status of ["active", "past_due", "unpaid", "paused"] as const) {
      it(`1. an owner that is ${status} keeps its payer's email`, () => {
        const d = decideSync(input({ billing: owned("active"), sub: sub({ id: "sub_O", status }) }));
        assert.equal(d.billing.billingEmail, "payer@example.com");
      });
    }

    it("active: records the status and sets the catalogue plan", () => {
      const d = decideSync(
        input({ billing: owned("past_due"), team: { plan: "pro", limit: 100 }, sub: sub({ id: "sub_O" }) }),
      );
      assert.equal(d.case, "1");
      assert.equal(d.billing.ownerStatus, "active");
      assert.equal(d.billing.version, 8);
      assert.equal(d.team, null, "already on the plan");
      assert.equal(d.attempt, null);
    });

    it("past_due: keeps the paid plan", () => {
      const d = decideSync(
        input({
          billing: owned("active"),
          team: { plan: "pro", limit: 100 },
          sub: sub({ id: "sub_O", status: "past_due" }),
        }),
      );
      assert.equal(d.case, "1");
      assert.equal(d.billing.ownerStatus, "past_due");
      assert.equal(d.team, null);
    });

    for (const status of ["canceled", "incomplete_expired", "unpaid", "paused"] as const) {
      it(`${status}: returns the team to its base and keeps the owner recorded`, () => {
        const d = decideSync(
          input({ billing: owned("active"), team: { plan: "pro", limit: 100 }, sub: sub({ id: "sub_O", status }) }),
        );
        assert.equal(d.case, "1");
        assert.deepEqual(d.team, { plan: "personal", limit: 10 });
        assert.equal(d.billing.ownerSubscriptionId, "sub_O");
        assert.equal(d.billing.ownerStatus, status);
      });
    }

    it("records a scheduled cancellation, keeps the paid plan, and clears it on resume", () => {
      const end = NOW + 30 * 86400_000;
      const scheduled = decideSync(
        input({
          billing: owned("active"),
          team: { plan: "pro", limit: 100 },
          sub: sub({ id: "sub_O", cancelsAt: end }),
        }),
      );
      assert.equal(scheduled.billing.cancelsAt, end);
      assert.equal(scheduled.billing.ownerStatus, "active");
      assert.equal(scheduled.team, null);
      const resumed = decideSync(
        input({
          billing: owned("active", { cancelsAt: end }),
          team: { plan: "pro", limit: 100 },
          sub: sub({ id: "sub_O", cancelsAt: null }),
        }),
      );
      assert.equal(resumed.billing.cancelsAt, null);
      assert.equal(resumed.team, null);
    });
  });

  describe("2. S is not the owner", () => {
    it("a. incomplete: the attempt moves to processing, entitlements unchanged", () => {
      for (const from of ["reserving", "pending"] as const) {
        const d = decideSync(
          input({ sub: sub({ status: "incomplete", paymentStatus: "unpaid" }), attempt: attempt(from) }),
        );
        assert.equal(d.case, "2a");
        assert.deepEqual(d.attempt, {
          id: "upg_aaaaaaaaaaaaaaaa",
          from,
          to: "processing",
          fields: { subscriptionId: "sub_S" },
        });
        assert.equal(d.team, null);
        assert.equal(d.billing.ownerSubscriptionId, null);
      }
      const already = decideSync(input({ sub: sub({ status: "incomplete" }), attempt: attempt("processing") }));
      assert.equal(already.attempt, null);
    });

    it("a. live but its session is not paid: no takeover, logged at error", () => {
      for (const paymentStatus of ["unpaid", "no_payment_required", null] as const) {
        const d = decideSync(input({ sub: sub({ paymentStatus }) }));
        assert.equal(d.case, "2a");
        assert.equal(d.team, null);
        assert.equal(d.billing.ownerSubscriptionId, null);
        assert.equal(d.log[0]?.level, "error");
      }
    });

    it("b. incomplete_expired: the attempt fails", () => {
      for (const from of ["reserving", "pending", "processing"] as const) {
        const d = decideSync(
          input({ sub: sub({ status: "incomplete_expired", paymentStatus: "unpaid" }), attempt: attempt(from) }),
        );
        assert.equal(d.case, "2b");
        assert.equal(d.attempt?.to, "failed");
        assert.equal(d.team, null);
      }
    });

    for (const status of ["canceled", "unpaid", "paused"] as const) {
      it(`c. ${status}: S never owned the team, so the attempt fails and nothing else changes`, () => {
        const d = decideSync(input({ sub: sub({ status }), attempt: attempt("processing") }));
        assert.equal(d.case, "2c");
        assert.equal(d.attempt?.to, "failed");
        assert.equal(d.team, null);
      });
    }

    it("c. a late event for a superseded, canceled subscription changes nothing", () => {
      const d = decideSync(
        input({
          billing: owned("active", { ownerSubscriptionId: "sub_new" }),
          team: { plan: "pro", limit: 100 },
          sub: sub({ id: "sub_old", status: "canceled" }),
          attempt: attempt("complete"),
        }),
      );
      assert.equal(d.case, "2c");
      assert.equal(d.attempt, null);
      assert.equal(d.team, null);
      assert.equal(d.billing.ownerSubscriptionId, "sub_new");
    });

    it("d. takeover with no owner: S owns the team, the base is recorded and the attempt completes", () => {
      const d = decideSync(input());
      assert.equal(d.case, "2d");
      assert.equal(d.billing.ownerSubscriptionId, "sub_S");
      assert.equal(d.billing.ownerStatus, "active");
      assert.equal(d.billing.plan, "pro");
      assert.deepEqual([d.billing.basePlan, d.billing.baseLimit], ["personal", 10]);
      assert.equal(d.billing.billingEmail, "payer@example.com");
      assert.deepEqual(d.team, { plan: "pro", limit: PRO.limit });
      assert.equal(d.attempt?.to, "complete");
      assert.deepEqual(d.followUps, []);
    });

    it("d. takeover over an owner that ended: the ended owner is not canceled again", () => {
      const d = decideSync(input({ billing: owned("canceled") }));
      assert.equal(d.case, "2d");
      assert.deepEqual(d.followUps, []);
    });

    for (const status of ["unpaid", "paused"] as const) {
      it(`d. takeover over a ${status} owner cancels it, so it cannot come back as a duplicate`, () => {
        const d = decideSync(input({ billing: owned(status) }));
        assert.equal(d.case, "2d");
        assert.deepEqual(d.followUps, [{ kind: "cancel_subscription", subscriptionId: "sub_O" }]);
      });
    }

    it("d. takeover expires another pending attempt's session", () => {
      const other = attempt("pending", "upg_bbbbbbbbbbbbbbbb");
      const d = decideSync(input({ current: other }));
      assert.deepEqual(d.followUps, [{ kind: "expire_session", attemptId: other.id, sessionId: other.sessionId! }]);
    });

    it("d. a missing or already-terminal attempt still lets the real payment take ownership, logged at warn", () => {
      for (const a of [null, attempt("expired")]) {
        const d = decideSync(input({ attempt: a, current: null }));
        assert.equal(d.case, "2d");
        assert.equal(d.billing.ownerSubscriptionId, "sub_S");
        assert.equal(d.attempt, null);
        assert.equal(d.log[0]?.level, "warn");
      }
    });

    it("d. a price no plan uses decides nothing", () => {
      assert.throws(() => decideSync(input({ sub: sub({ lookupKey: "unknown" }) })), UnknownPriceError);
      assert.throws(
        () => decideSync(input({ sub: sub({ lookupKey: "unknown", pricePlan: "pro" }) })),
        UnknownPriceError,
        "a lookup_key no plan uses is not overridden by the metadata",
      );
      for (const pricePlan of [null, "personal", "nosuch"])
        assert.throws(
          () => decideSync(input({ sub: sub({ lookupKey: null, pricePlan }) })),
          UnknownPriceError,
          String(pricePlan),
        );
    });

    it("d. a former price of a plan, whose lookup_key moved to a newer price, is that plan by its metadata", () => {
      const d = decideSync(input({ sub: sub({ lookupKey: null, pricePlan: "pro" }) }));
      assert.equal(d.case, "2d");
      assert.equal(d.billing.plan, "pro");
      assert.deepEqual(d.team, { plan: "pro", limit: 100 });
    });

    for (const ownerStatus of ["active", "trialing", "past_due"] as const) {
      it(`e. duplicate while the owner is ${ownerStatus}: cleanup recorded, attempt marked, entitlements unchanged`, () => {
        const d = decideSync(input({ billing: owned(ownerStatus), team: { plan: "pro", limit: 100 } }));
        assert.equal(d.case, "2e");
        assert.equal(d.team, null);
        assert.equal(d.billing.ownerSubscriptionId, "sub_O");
        assert.equal(d.attempt?.to, "duplicate");
        assert.deepEqual(
          [d.cleanup?.subscriptionId, d.cleanup?.paymentIntentId, d.cleanup?.amount, d.cleanup?.state],
          ["sub_S", "pi_1", 4900, "open"],
        );
        assert.deepEqual(d.followUps, [{ kind: "cleanup", subscriptionId: "sub_S" }]);
      });
    }

    it("e. a replay after the cleanup row exists resumes it without writing another", () => {
      const d = decideSync(input({ billing: owned("active"), attempt: attempt("duplicate"), cleanupExists: true }));
      assert.equal(d.case, "2e");
      assert.equal(d.cleanup, null);
      assert.equal(d.attempt, null);
      assert.deepEqual(d.followUps, [{ kind: "cleanup", subscriptionId: "sub_S" }]);
    });

    it("e. a late active event for a former owner is a duplicate, not a takeover", () => {
      const d = decideSync(
        input({
          billing: owned("active", { ownerSubscriptionId: "sub_new" }),
          sub: sub({ id: "sub_old" }),
          attempt: attempt("complete"),
        }),
      );
      assert.equal(d.case, "2e");
      assert.equal(d.billing.ownerSubscriptionId, "sub_new");
    });
  });
});
