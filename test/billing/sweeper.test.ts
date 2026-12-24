// The duplicate-cleanup sweeper. The first block runs on each BillingStore, in
// memory and against DynamoDB Local when DYNAMODB_ENDPOINT is set: cleanup rows are made the way production makes
// them, by the webhook over a fake Stripe (test/support/billing-harness.ts), and then no further event arrives, so
// only the sweeper can carry them on. The second block drives the sweep's own rules (order, time, failures, the key)
// over rows written straight into the memory store.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PRICE_BUDGET_MS, PRICE_MISMATCH_MESSAGE } from "../../src/billing/catalogue.js";
import { MAX_FAILED_REFUNDS, NEEDS_OPERATOR_MESSAGE } from "../../src/billing/cleanup.js";
import { StripeError, StripeHttpClient, type StripeClient } from "../../src/billing/stripe.js";
import {
  createCleanupSweeper,
  OVERDUE_MESSAGE,
  OVERDUE_MS,
  MIN_START_MS,
  PRICE_CHECK_FAILED_MESSAGE,
  RESERVE_MS,
  sweeperConfig,
  sweeperFromEnv,
  type SweepResult,
} from "../../src/billing/sweeper.js";
import type { CleanupRow } from "../../src/domain/billing.js";
import { paidPlan } from "../../src/domain/plans.js";
import type { Logger } from "../../src/log.js";
import { DynamoBillingStore } from "../../src/store/dynamo.js";
import { MemoryStores } from "../../src/store/memory.js";
import type { BillingStore } from "../../src/store/types.js";
import {
  arrangeDuplicateRace,
  BACKENDS,
  endpoint,
  fixture,
  harness,
  T0,
  takeoverBySubOwn,
  useBackend,
  type Harness,
} from "../support/billing-harness.js";
import { FakeStripe } from "../support/fake-stripe.js";

const HOUR = 3600_000;

type Line = { level: string; msg: string; fields: Record<string, unknown> };

function sweeperOver(store: BillingStore, stripe: StripeClient, clock: { now: number }, checkPrices = false) {
  const logs: Line[] = [];
  const logger: Logger = {
    info: (msg, fields = {}) => logs.push({ level: "info", msg, fields }),
    error: (msg, fields = {}) => logs.push({ level: "error", msg, fields }),
  };
  const sweep = createCleanupSweeper({ store, stripe, checkPrices, logger, now: () => clock.now });
  return { sweep, logs, overdue: () => logs.filter((l) => l.msg === OVERDUE_MESSAGE) };
}

const swept = (r: Partial<SweepResult>): SweepResult => ({
  open: 0,
  done: 0,
  waiting: 0,
  failed: 0,
  deferred: 0,
  overdue: 0,
  needsOperator: 0,
  pricesCompared: 0,
  ...r,
});

const refundKeys = (stripe: FakeStripe) =>
  stripe.calls.filter((c) => c.method === "createRefund").map((c) => c.args[1]);

/** An open row whose subscription is not canceled yet, first paid by pi_<id> for 100. */
const row = (id: string, createdAt: number): CleanupRow => ({
  subscriptionId: id,
  team: "acme",
  attemptId: null,
  invoiceId: `in_${id}`,
  paymentIntentId: `pi_${id}`,
  amount: 100,
  canceled: false,
  refundIds: [],
  refunded: false,
  state: "open",
  failures: 0,
  lastError: null,
  createdAt,
  reopenedAt: null,
  version: 0,
});

/** Commits each row through the store's own sync transaction, as the webhook's sync does, on either backend. */
async function seed(store: BillingStore, rows: CleanupRow[]) {
  for (const cleanup of rows) {
    const billing = await store.get("acme");
    const r = await store.commitSync("acme", {
      expectedVersion: billing.version,
      decision: { billing, team: null, attempt: null, cleanup, fences: [] },
      now: cleanup.createdAt,
    });
    assert.equal(r, "committed");
  }
}

/** The deployed Lambda's timeout (infra/billing.tf); each invocation's remaining time counts down from it. */
const LAMBDA_TIMEOUT_MS = 300_000;

/**
 * `n` open rows, oldest first, whose subscription reads hang past any request deadline (Stripe slow or unreachable
 * for them), so each one spends whatever budget the sweep gives it and stays open; then `fast` rows that close.
 */
async function arrangeSlowRows(h: Harness, n: number, fast: string[] = [], opts: { readMs?: number } = {}) {
  h.stripe.clock = () => h.clock.now;
  h.stripe.advance = (ms) => {
    h.clock.now += ms;
  };
  const slow = Array.from({ length: n }, (_, i) => `sub_slow${String(i).padStart(2, "0")}`);
  h.stripe.delayOf = (method, args) => (method === "getSubscription" && slow.includes(args[0] as string) ? HOUR : 0);
  const rows = [...slow, ...fast].map((id, i) => row(id, T0 - (40 * HOUR - i * 60_000)));
  for (const r of rows) h.stripe.addSubscription({ id: r.subscriptionId, status: "active", team: "acme" });
  await seed(h.store, rows);
  // Store time, which the run's clock also spends: each re-read after a resume takes opts.readMs.
  const readMs = opts.readMs ?? 0;
  const store: BillingStore = new Proxy(h.store, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (prop !== "getCleanup" || !readMs) return typeof v === "function" ? v.bind(target) : v;
      return async (id: string) => {
        h.clock.now += readMs;
        return target.getCleanup(id);
      };
    },
  });
  const s = sweeperOver(store, h.stripe, h.clock);
  /** One invocation, with the Lambda's remaining time as its deadline. */
  const invoke = () => {
    const end = h.clock.now + LAMBDA_TIMEOUT_MS;
    return s.sweep(() => end - h.clock.now);
  };
  const reads = (id: string) => h.stripe.calls.filter((c) => c.method === "getSubscription" && c.args[0] === id).length;
  return { slow, invoke, reads, ...s };
}

function backendSuite() {
  /** The duplicate race through the webhook, leaving sub_dup's cleanup open when the webhook answers 500. */
  async function openByWebhook(h: Harness) {
    await arrangeDuplicateRace(h);
    assert.equal((await h.send(takeoverBySubOwn())).status, 500);
    const c = (await h.store.getCleanup("sub_dup"))!;
    assert.equal(c.state, "open");
    assert.equal(c.canceled, true);
    return sweeperOver(h.store, h.stripe, h.clock);
  }

  it("resumes a refund Stripe answers with a cached 500 under the same key every hour, and alarms after 24 hours", async () => {
    const h = await harness();
    h.stripe.cachedRefundErrors.add("dup-refund-sub_dup-0");
    const s = await openByWebhook(h);

    // No event reaches the row again (a sandbox stops retrying the delivery within hours). Each hourly sweep retries
    // the same key, records the failure and does not alarm while the row is younger than 24 hours.
    for (let hour = 1; hour <= 24; hour++) {
      h.clock.now = T0 + hour * HOUR;
      assert.deepEqual(await s.sweep(), swept({ open: 1, failed: 1 }), `hour ${hour}`);
    }
    assert.equal(s.overdue().length, 0);

    h.clock.now = T0 + 25 * HOUR;
    assert.deepEqual(await s.sweep(), swept({ open: 1, failed: 1, overdue: 1 }));
    const [alarm] = s.overdue();
    assert.equal(alarm.level, "error");
    assert.deepEqual(
      {
        subscription: alarm.fields.subscription,
        team: alarm.fields.team,
        open_since: alarm.fields.open_since,
        reopened: alarm.fields.reopened,
        hours_open: alarm.fields.hours_open,
        canceled: alarm.fields.canceled,
        failures: alarm.fields.failures,
      },
      {
        subscription: "sub_dup",
        team: "acme",
        open_since: new Date(T0).toISOString(),
        reopened: false,
        hours_open: 25,
        canceled: true,
        failures: 26,
      },
    );
    assert.match(String(alarm.fields.last_error), /cached answer for dup-refund-sub_dup-0/);

    // The key never moved on while the outcome was unknown, and nothing was refunded.
    const keys = refundKeys(h.stripe);
    assert.equal(keys.length, 26);
    assert.ok(keys.every((k) => k === "dup-refund-sub_dup-0"));
    assert.equal(h.stripe.refunds.size, 0);

    // Stripe finally answers the key: the next sweep refunds once and closes the row, without alarming.
    h.stripe.cachedRefundErrors.clear();
    h.clock.now = T0 + 26 * HOUR;
    assert.deepEqual(await s.sweep(), swept({ open: 1, done: 1 }));
    assert.equal(s.overdue().length, 1);
    const c = (await h.store.getCleanup("sub_dup"))!;
    assert.equal(c.state, "done");
    assert.equal(c.refunded, true);
    assert.deepEqual(c.refundIds, ["re_fake_0"]);
    assert.deepEqual(h.stripe.refunds.get("re_fake_0"), {
      id: "re_fake_0",
      amount: 4900,
      status: "succeeded",
      payment_intent: "pi_dup",
      metadata: { cleanup: "sub_dup" },
    });
    assert.deepEqual(refundKeys(h.stripe).at(-1), "dup-refund-sub_dup-0");
    assert.deepEqual(await s.sweep(), swept({}));
  });

  it("finds a refund that a 500 actually made by the refund listing, and makes no second one", async () => {
    const h = await harness();
    h.stripe.refundThenFail();
    const s = await openByWebhook(h);
    assert.equal(h.stripe.refunds.get("re_fake_0")?.status, "succeeded");

    h.clock.now = T0 + HOUR;
    assert.deepEqual(await s.sweep(), swept({ open: 1, done: 1 }));
    assert.equal(h.stripe.count("createRefund"), 1);
    const c = (await h.store.getCleanup("sub_dup"))!;
    assert.equal(c.state, "done");
    assert.deepEqual(c.refundIds, ["re_fake_0"]);
  });

  it("waits on a refund that a 500 made and left pending, then closes the row once it succeeds", async () => {
    const h = await harness();
    h.stripe.newRefundStatus = "pending";
    h.stripe.refundThenFail();
    const s = await openByWebhook(h);

    h.clock.now = T0 + HOUR;
    assert.deepEqual(await s.sweep(), swept({ open: 1, waiting: 1 }));
    assert.deepEqual((await h.store.getCleanup("sub_dup"))!.refundIds, ["re_fake_0"]);
    h.clock.now = T0 + 2 * HOUR;
    assert.deepEqual(await s.sweep(), swept({ open: 1, waiting: 1 }));
    assert.equal(h.stripe.count("createRefund"), 1);

    h.stripe.setRefundStatus("re_fake_0", "succeeded");
    h.clock.now = T0 + 3 * HOUR;
    assert.deepEqual(await s.sweep(), swept({ open: 1, done: 1 }));
    assert.equal(h.stripe.count("createRefund"), 1);
  });

  it("moves an open row whose refunds reached the cap to needs_operator, and never resumes it again", async () => {
    const h = await harness();
    h.stripe.cachedRefundErrors.add("dup-refund-sub_dup-0");
    const s = await openByWebhook(h);
    // Every refund this cleanup made has failed (made outside this run; Stripe lists them by metadata.cleanup).
    for (let n = 0; n < MAX_FAILED_REFUNDS; n++)
      h.stripe.addRefund({
        id: `re_failed_${n}`,
        amount: 4900,
        status: n % 2 ? "canceled" : "failed",
        payment_intent: "pi_dup",
        metadata: { cleanup: "sub_dup" },
      });
    const refundsBefore = h.stripe.count("createRefund");

    h.clock.now = T0 + OVERDUE_MS + HOUR;
    assert.deepEqual(await s.sweep(), swept({ open: 1, needsOperator: 1 }));
    assert.equal(h.stripe.count("createRefund"), refundsBefore);
    assert.equal(s.overdue().length, 0, "a terminal row is paged on entry, not as overdue");
    const c = (await h.store.getCleanup("sub_dup"))!;
    assert.equal(c.state, "needs_operator");
    const page = s.logs.filter((l) => l.msg === NEEDS_OPERATOR_MESSAGE);
    assert.equal(page.length, 1);
    assert.equal(page[0].level, "error");

    // Later sweeps do not list it, call Stripe for it, or log it again.
    const callsBefore = h.stripe.calls.length;
    h.clock.now += HOUR;
    assert.deepEqual(await s.sweep(), swept({}));
    assert.equal(h.stripe.calls.length, callsBefore);
    assert.deepEqual(await h.store.getCleanup("sub_dup"), c);
    assert.equal(s.logs.filter((l) => l.msg === NEEDS_OPERATOR_MESSAGE).length, 1);
  });

  it("still makes a replacement refund while the failed refunds are below the cap", async () => {
    const h = await harness();
    h.stripe.cachedRefundErrors.add("dup-refund-sub_dup-0");
    const s = await openByWebhook(h);
    for (let n = 0; n < MAX_FAILED_REFUNDS - 1; n++)
      h.stripe.addRefund({
        id: `re_failed_${n}`,
        amount: 4900,
        status: "failed",
        payment_intent: "pi_dup",
        metadata: { cleanup: "sub_dup" },
      });

    h.clock.now = T0 + HOUR;
    assert.deepEqual(await s.sweep(), swept({ open: 1, done: 1 }));
    assert.equal(refundKeys(h.stripe).at(-1), `dup-refund-sub_dup-${MAX_FAILED_REFUNDS - 1}`);
    assert.equal((await h.store.getCleanup("sub_dup"))!.state, "done");
  });

  it("counts a reopened row's 24 hours from its reopening, not its creation", async () => {
    const h = await harness();
    await arrangeDuplicateRace(h);
    await h.send(takeoverBySubOwn());
    assert.equal((await h.store.getCleanup("sub_dup"))!.state, "done");

    // Ten days later the refund fails; the reopened row's replacement refund gets a cached 500.
    const reopenedAt = T0 + 10 * 24 * HOUR;
    h.clock.now = reopenedAt;
    h.stripe.setRefundStatus("re_fake_0", "failed");
    h.stripe.cachedRefundErrors.add("dup-refund-sub_dup-1");
    assert.equal((await h.send(fixture("refund.failed"))).status, 500);
    const c = (await h.store.getCleanup("sub_dup"))!;
    assert.deepEqual([c.state, c.reopenedAt], ["open", reopenedAt]);

    const s = sweeperOver(h.store, h.stripe, h.clock);
    h.clock.now = reopenedAt + 23 * HOUR;
    assert.deepEqual(await s.sweep(), swept({ open: 1, failed: 1 }));
    h.clock.now = reopenedAt + OVERDUE_MS + HOUR;
    assert.deepEqual(await s.sweep(), swept({ open: 1, failed: 1, overdue: 1 }));
    const [alarm] = s.overdue();
    assert.equal(alarm.fields.reopened, true);
    assert.equal(alarm.fields.open_since, new Date(reopenedAt).toISOString());
    assert.deepEqual(alarm.fields.refund_ids, ["re_fake_0"]);
    assert.ok(
      refundKeys(h.stripe)
        .slice(1)
        .every((k) => k === "dup-refund-sub_dup-1"),
    );
  });

  it("reaches a younger row in the same run even when every older row spends its whole Stripe budget", async () => {
    const h = await harness();
    const t = await arrangeSlowRows(h, 4, ["sub_young"]);
    const r = await t.invoke();
    assert.equal(r.deferred, 0);
    assert.equal(t.reads("sub_young"), 1);
    assert.equal((await h.store.getCleanup("sub_young"))!.state, "done");
    for (const id of t.slow) {
      assert.equal(t.reads(id), 1, id);
      const c = (await h.store.getCleanup(id))!;
      assert.equal(c.state, "open", id);
      assert.equal(c.failures, 1, id);
    }
  });

  it("reaches every row within two hourly runs when one run cannot reach them all", async () => {
    const h = await harness();
    const t = await arrangeSlowRows(h, 30);
    const first = await t.invoke();
    assert.ok(first.deferred > 0, "the first run has no time for every row");
    h.clock.now = T0 + HOUR;
    await t.invoke();
    assert.deepEqual(
      t.slow.filter((id) => t.reads(id) === 0),
      [],
    );
  });

  it("reaches every row when what each row really costs lets a run start fewer rows than an estimate would", async () => {
    // Review of 0ac0fec: 56 slow rows, each spending its 10 s budget plus 250 ms of store time, let a 300 s run start
    // 27 rows, not the 28 an estimate from the budget alone gives; moving on by 28 every hour skipped the same rows.
    const h = await harness();
    const t = await arrangeSlowRows(h, 56, [], { readMs: 250 });
    for (let hour = 0; hour < 11; hour++) {
      h.clock.now = T0 + hour * HOUR;
      await t.invoke();
    }
    assert.deepEqual(
      t.slow.filter((id) => t.reads(id) === 0),
      [],
    );
    // Each run took over where the last one stopped, so no row was started twice before every row had been started.
    const firstRound = h.stripe.calls
      .filter((c) => c.method === "getSubscription")
      .slice(0, 56)
      .map((c) => c.args[0]);
    assert.equal(new Set(firstRound).size, 56);
  });

  it("does nothing, and calls nothing, when no row is open", async () => {
    const h = await harness();
    const s = sweeperOver(h.store, h.stripe, h.clock);
    assert.deepEqual(await s.sweep(), swept({}));
    assert.equal(h.stripe.calls.length, 0);
    assert.deepEqual(s.logs, [{ level: "info", msg: "billing cleanup sweep", fields: swept({}) }]);
  });
}

for (const b of BACKENDS) {
  describe(`billing cleanup sweeper (${b.name})`, function () {
    before(function () {
      if (b.name !== "memory" && !endpoint) {
        console.log("    DYNAMODB_ENDPOINT is not set; skipping the DynamoDB sweeper tests");
        this.skip();
      }
      useBackend(b);
    });
    backendSuite();
  });
}

describe("billing cleanup sweeper: the sweep's own rules", () => {
  function arrange() {
    const clock = { now: T0 };
    const stores = new MemoryStores();
    const stripe = new FakeStripe();
    for (const [id, age] of [
      ["sub_new", HOUR],
      ["sub_old", 30 * HOUR],
    ] as const) {
      stores.billing.cleanups.set(id, row(id, T0 - age));
      stripe.addSubscription({ id, status: "active", team: "acme" });
    }
    return { clock, stores, stripe, ...sweeperOver(stores.billing, stripe, clock) };
  }

  it("goes by subscription id and keeps going past a row whose step fails", async () => {
    const t = arrange();
    t.stripe.fail("getSubscription");
    t.stripe.fail("cancelSubscription");
    assert.deepEqual(await t.sweep(), swept({ open: 2, failed: 2, overdue: 1 }));
    assert.deepEqual(
      t.stripe.calls.filter((c) => c.method === "getSubscription").map((c) => c.args[0]),
      ["sub_new", "sub_old"],
    );
    assert.equal(t.stores.billing.cleanups.get("sub_new")!.failures, 1);
    assert.equal(t.stores.billing.cleanups.get("sub_old")!.failures, 1);
    assert.deepEqual(
      t.overdue().map((l) => [l.fields.subscription, l.fields.hours_open, l.fields.failures]),
      [["sub_old", 30, 1]],
    );
    // A sweep that reached every row records no cursor.
    assert.equal(await t.stores.billing.sweepCursor(), null);
  });

  it("continues after the last row it started when it runs out of time, and fails if it cannot record that", async () => {
    const t = arrange();
    // Time for one row: the sweep starts sub_new, defers sub_old and records sub_new as the cursor.
    let left = MIN_START_MS;
    const once = () => {
      const l = left;
      left = 0;
      return l;
    };
    assert.deepEqual(await t.sweep(once), swept({ open: 2, done: 1, deferred: 1, overdue: 1 }));
    assert.equal(await t.stores.billing.sweepCursor(), "sub_new");
    // sub_a sorts before both, but the next sweep starts after the cursor: sub_old, then (wrapping) sub_a.
    const add = (id: string) => {
      t.stores.billing.cleanups.set(id, {
        ...t.stores.billing.cleanups.get("sub_old")!,
        subscriptionId: id,
        state: "open",
      });
      t.stripe.addSubscription({ id, status: "active", team: "acme" });
    };
    add("sub_a");
    left = MIN_START_MS;
    await t.sweep(once);
    assert.equal(t.stripe.calls.filter((c) => c.method === "getSubscription").at(-1)!.args[0], "sub_old");
    assert.equal(await t.stores.billing.sweepCursor(), "sub_old");

    // A cursor that cannot be saved fails the invocation, after the summary, so the error alarm reports it.
    add("sub_b");
    t.stores.billing.setSweepCursor = async () => {
      throw Object.assign(new Error("denied"), { name: "AccessDeniedException" });
    };
    left = MIN_START_MS;
    await assert.rejects(
      t.sweep(once),
      /billing cleanup sweep: 1 step\(s\) failed: sweep cursor \(AccessDeniedException\)/,
    );
    assert.ok(t.logs.some((l) => l.msg === "billing cleanup sweep: cursor not saved" && l.fields.after === "sub_a"));
  });

  it("defers rows it has no time for, and still alarms on the overdue ones", async () => {
    const t = arrange();
    assert.deepEqual(await t.sweep(() => MIN_START_MS - 1), swept({ open: 2, deferred: 2, overdue: 1 }));
    assert.equal(t.stripe.calls.length, 0);
    assert.deepEqual(
      t.overdue().map((l) => l.fields.subscription),
      ["sub_old"],
    );
    // The next sweep, with time, takes them.
    assert.deepEqual(await t.sweep(() => MIN_START_MS), swept({ open: 2, done: 2 }));
  });

  it("logs the overdue line with the msg the deployed metric filter selects", () => {
    // infra/billing.tf counts `{ $.msg = "<OVERDUE_MESSAGE>" }`. CloudWatch applies that JSON selector to the JSON
    // after the Lambda runtime's "<timestamp>\t<request id>\tERROR\t" prefix (checked with TestMetricFilter), so the two strings are the whole contract; this keeps them from drifting apart.
    const tf = readFileSync("infra/billing.tf", "utf8");
    const m =
      /resource "aws_cloudwatch_log_metric_filter" "billing_cleanup_overdue" \{[\s\S]*?pattern\s*=\s*"\{ \$\.msg = \\"([^"\\]+)\\" \}"/s.exec(
        tf,
      );
    assert.ok(m, "the overdue metric filter's pattern is a $.msg selector");
    assert.equal(m[1], OVERDUE_MESSAGE);
  });

  it("logs the needs-operator line with the msg the deployed metric filters select", () => {
    // Both log groups that can move a row to needs_operator (the API's webhook and the sweeper) have a filter.
    const tf = readFileSync("infra/billing.tf", "utf8");
    for (const name of ["billing_cleanup_needs_operator_api", "billing_cleanup_needs_operator_sweeper"]) {
      const m = new RegExp(
        `resource "aws_cloudwatch_log_metric_filter" "${name}" \\{[\\s\\S]*?pattern\\s*=\\s*"\\{ \\$\\.msg = \\\\"([^"\\\\]+)\\\\" \\}"`,
      ).exec(tf);
      assert.ok(m, `${name} is a $.msg selector`);
      assert.equal(m[1], NEEDS_OPERATOR_MESSAGE);
    }
  });

  describe("the plans' prices", () => {
    const pro = paidPlan("pro")!;
    const inStripe = (p: { amount: number; currency: string; interval: string; interval_count: number }) => ({
      id: "price_x",
      unit_amount: p.amount,
      currency: p.currency,
      recurring: { interval: p.interval, interval_count: p.interval_count },
    });
    function prices() {
      const stripe = new FakeStripe();
      stripe.prices.set(pro.lookupKey, inStripe(pro.price));
      const store = new MemoryStores().billing;
      const clock = { now: T0 };
      const s = sweeperOver(store, stripe, clock, true);
      return { stripe, store, clock, ...s, errors: () => s.logs.filter((l) => l.level === "error") };
    }

    it("says nothing while Stripe charges what GET /plans states", async () => {
      const t = prices();
      assert.deepEqual(await t.sweep(), swept({ pricesCompared: 1 }));
      assert.equal(t.stripe.count("priceForLookupKey"), 1);
      assert.deepEqual(t.errors(), []);
    });

    it("logs the alarmed line on every sweep while Stripe has another price, or none", async () => {
      const t = prices();
      t.stripe.prices.set(pro.lookupKey, inStripe({ ...pro.price, amount: 14900 }));
      await t.sweep();
      t.stripe.prices.delete(pro.lookupKey);
      await t.sweep();
      assert.deepEqual(
        t.errors().map((l) => [l.msg, l.fields.plan, l.fields.stated, (l.fields.stripe as any)?.unit_amount ?? null]),
        [
          [PRICE_MISMATCH_MESSAGE, "pro", pro.price, 14900],
          [PRICE_MISMATCH_MESSAGE, "pro", pro.price, null],
        ],
      );
    });

    const throttled = Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" });
    const failures: [string, (t: ReturnType<typeof prices>) => void, string][] = [
      ["a lost answer", (t) => t.stripe.loseResponse("priceForLookupKey"), "StripeError 0"],
      ["a refusal", (t) => t.stripe.refuse("priceForLookupKey"), "StripeError 400"],
      [
        "a key SSM does not give",
        (t) => (t.stripe.priceForLookupKey = () => Promise.reject(throttled)),
        "ThrottlingException",
      ],
    ];
    for (const [why, arrangeFailure, kind] of failures) {
      it(`refunds, cancels and succeeds whatever the price check does: ${why}`, async () => {
        const t = prices();
        t.store.cleanups.set("sub_dup", row("sub_dup", T0));
        t.stripe.addSubscription({ id: "sub_dup", status: "active", team: "acme" });
        arrangeFailure(t);
        assert.deepEqual(await t.sweep(), swept({ open: 1, done: 1 }));
        assert.equal(t.store.cleanups.get("sub_dup")!.state, "done");
        assert.equal(t.stripe.count("cancelSubscription"), 1);
        assert.equal(t.stripe.count("createRefund"), 1);
        assert.deepEqual(t.errors(), [
          { level: "error", msg: PRICE_CHECK_FAILED_MESSAGE, fields: { plan: "pro", kind } },
        ]);
        assert.equal(t.logs.at(-1)!.msg, "billing cleanup sweep", "the summary is still logged");
      });
    }

    it("asks for prices only after the rows, and gives up on a slow answer within its budget", async () => {
      const t = prices();
      t.store.cleanups.set("sub_dup", row("sub_dup", T0));
      t.stripe.addSubscription({ id: "sub_dup", status: "active", team: "acme" });
      t.stripe.clock = () => t.clock.now;
      t.stripe.advance = (ms) => void (t.clock.now += ms);
      t.stripe.delays.set("priceForLookupKey", 10 * PRICE_BUDGET_MS);
      assert.deepEqual(await t.sweep(), swept({ open: 1, done: 1 }));
      assert.equal(t.stripe.calls.at(-1)!.method, "priceForLookupKey");
      assert.equal(t.clock.now, T0 + PRICE_BUDGET_MS);
      assert.ok(PRICE_BUDGET_MS < RESERVE_MS, "what the rows leave over is enough");
    });

    it("asks Stripe from the deployed wiring only where billing is on", async () => {
      const proto = DynamoBillingStore.prototype;
      const { openCleanups, sweepCursor } = proto;
      proto.openCleanups = async () => [];
      proto.sweepCursor = async () => null;
      try {
        const env = { LOOKOUT_TEAMS_TABLE: "t", LOOKOUT_STRIPE_API_KEY_PARAMETER: "/k" };
        const noKey = async () => {
          throw new Error("no key here");
        };
        let reads = 0;
        const counted = () => (reads++, noKey());
        await sweeperFromEnv(env, counted)();
        assert.equal(reads, 0);
        const billing = { ...env, LOOKOUT_BILLING_RETURN_URL: "https://api.example/billing/return" };
        await sweeperFromEnv(billing, counted)();
        assert.equal(reads, 1);
      } finally {
        Object.assign(proto, { openCleanups, sweepCursor });
      }
    });

    it("logs the two msgs the deployed metric filters select", () => {
      const tf = readFileSync("infra/billing.tf", "utf8");
      const filter = /"aws_cloudwatch_log_metric_filter" "billing_price_mismatch" \{[\s\S]*?pattern\s*=\s*(.*)\n/.exec(
        tf,
      );
      assert.deepEqual(
        [...(filter?.[1] ?? "").matchAll(/\$\.msg = \\"([^"\\]+)\\"/g)].map((m) => m[1]),
        [PRICE_MISMATCH_MESSAGE, PRICE_CHECK_FAILED_MESSAGE],
      );
    });
  });

  it("fails the invocation after trying every row when a failure is not one a retry would cure", async () => {
    const t = arrange();
    const stripe = new Proxy(t.stripe, {
      get(target, prop, receiver) {
        if (prop === "bounded") return () => stripe;
        if (prop === "getSubscription")
          return async (id: string) => {
            if (id === "sub_old") throw new StripeError(401, null, "stripe GET /v1/subscriptions/sub_old: 401");
            return target.getSubscription(id);
          };
        return Reflect.get(target, prop, receiver);
      },
    });
    const s = sweeperOver(t.stores.billing, stripe, t.clock);
    await assert.rejects(s.sweep(), /billing cleanup sweep: 1 step\(s\) failed: sub_old \(StripeError 401\)/);
    // The other row was still resumed, the overdue one still alarmed, and the summary still logged.
    assert.equal(t.stores.billing.cleanups.get("sub_new")!.state, "done");
    assert.equal(s.overdue().length, 1);
    assert.deepEqual(s.logs.at(-1)!.fields, swept({ open: 2, done: 1, failed: 1, overdue: 1 }));
  });

  it("never puts the key in a log line, a row or the thrown error, whatever Stripe answers", async () => {
    const t = arrange();
    const key = "rk_test_sweeper_never_logs_this_key_1234567890";
    // Stripe's error text can quote part of the key it was sent; the client keeps only status, type, code and request.
    const stripe = new StripeHttpClient({
      apiKey: async () => key,
      fetch: async () =>
        new Response(JSON.stringify({ error: { type: "invalid_request_error", message: `Invalid API Key: ${key}` } }), {
          status: 401,
          headers: { "request-id": "req_abc123" },
        }),
    });
    const s = sweeperOver(t.stores.billing, stripe, t.clock);
    const thrown = await s.sweep().then(
      () => assert.fail("the sweep should fail on a 401"),
      (e: Error) => e.message,
    );
    const everything = JSON.stringify([s.logs, [...t.stores.billing.cleanups.values()], thrown]);
    assert.ok(!everything.includes(key) && !everything.includes("sweeper_never_logs"), everything);
    assert.match(t.stores.billing.cleanups.get("sub_old")!.lastError ?? "", /401 invalid_request_error req_abc123/);
  });

  it("fails the invocation when the key cannot be read from SSM", async () => {
    const t = arrange();
    const stripe = new StripeHttpClient({
      apiKey: async () => {
        throw new Error("not authorized to perform ssm:GetParameter");
      },
    });
    const s = sweeperOver(t.stores.billing, stripe, t.clock);
    await assert.rejects(s.sweep(), /2 step\(s\) failed: sub_new \(Error\), sub_old \(Error\)/);
    assert.equal(t.stores.billing.cleanups.get("sub_new")!.failures, 1);
  });

  it("is configured from the environment, and reads the key only when a row needs Stripe", () => {
    assert.throws(
      () => sweeperConfig({}),
      /missing configuration: LOOKOUT_TEAMS_TABLE, LOOKOUT_STRIPE_API_KEY_PARAMETER/,
    );
    const env = {
      LOOKOUT_TEAMS_TABLE: "lookout-staging-teams",
      LOOKOUT_STRIPE_API_KEY_PARAMETER: "/lookout-staging/api/stripe-api-key",
    };
    assert.deepEqual(sweeperConfig(env), {
      table: "lookout-staging-teams",
      apiKeyParameter: "/lookout-staging/api/stripe-api-key",
      mode: null,
      checkPrices: false,
    });
    assert.equal(
      sweeperConfig({ ...env, LOOKOUT_BILLING_RETURN_URL: "https://api.example/billing/return" }).checkPrices,
      true,
    );
    assert.equal(sweeperConfig({ ...env, LOOKOUT_STRIPE_MODE: "live" }).mode, "live");
    assert.throws(() => sweeperConfig({ ...env, LOOKOUT_STRIPE_MODE: "prod" }), /LOOKOUT_STRIPE_MODE/);
    let reads = 0;
    sweeperFromEnv(env, async () => {
      reads++;
      return "unused";
    });
    assert.equal(reads, 0);
  });
});
