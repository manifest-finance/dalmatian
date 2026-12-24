// flatPrice: which Stripe prices GET /v1/plans can state as the contract's Price. Anything it cannot state
// lists as null rather than failing the response check.
import assert from "node:assert/strict";
import { Catalogue, flatPrice, PRICE_MISMATCH_MESSAGE } from "../../src/billing/catalogue.js";
import { paidPlan } from "../../src/domain/plans.js";
import type { StripePrice } from "../../src/billing/stripe.js";

const MONTHLY: StripePrice = {
  id: "price_1",
  unit_amount: 2900,
  currency: "usd",
  recurring: { interval: "month", interval_count: 1 },
};

describe("flatPrice", () => {
  it("states a flat recurring price without its id", () => {
    assert.deepEqual(flatPrice(MONTHLY), { amount: 2900, currency: "usd", interval: "month", interval_count: 1 });
    assert.deepEqual(flatPrice({ ...MONTHLY, unit_amount: 0, recurring: { interval: "year", interval_count: 2 } }), {
      amount: 0,
      currency: "usd",
      interval: "year",
      interval_count: 2,
    });
  });

  it("is null for a price the contract cannot state", () => {
    const unsupported: [string, StripePrice][] = [
      ["tiered or metered: no unit_amount", { ...MONTHLY, unit_amount: null }],
      ["one-time: no recurring interval", { ...MONTHLY, recurring: null }],
      ["an interval outside the contract", { ...MONTHLY, recurring: { interval: "fortnight", interval_count: 1 } }],
      ["a zero interval count", { ...MONTHLY, recurring: { interval: "month", interval_count: 0 } }],
      ["a fractional amount", { ...MONTHLY, unit_amount: 29.5 }],
      ["a negative amount", { ...MONTHLY, unit_amount: -1 }],
      ["an upper-case currency", { ...MONTHLY, currency: "USD" }],
    ];
    for (const [why, p] of unsupported) assert.equal(flatPrice(p), null, why);
  });
});

describe("Catalogue.list", () => {
  it("lists the unclaimed plan with limit 3, not purchasable, no price", async () => {
    const log = { info() {}, warn() {}, error() {} } as never;
    const { plans } = await new Catalogue({ stripe: null, logger: log, elapsed: () => 0 }).list();
    assert.deepEqual(plans[0], { plan: "unclaimed", limit: 3, purchasable: false, price: null });
  });

  it("logs an error when Stripe's price is not the one the public GET /plans states, and lists Stripe's", async () => {
    const pro = paidPlan("pro")!;
    const { amount, currency, ...recurring } = pro.price;
    const stated: StripePrice = { id: "price_1", unit_amount: amount, currency, recurring };
    const listed = async (price: StripePrice | null) => {
      const errors: string[] = [];
      const logger = { info() {}, warn() {}, error: (msg: string) => void errors.push(msg) };
      const stripe = { bounded: () => stripe, priceForLookupKey: async () => price } as never;
      const { plans } = await new Catalogue({ stripe, logger, elapsed: () => 0 }).list();
      return { price: plans.find((p) => p.plan === "pro")?.price, errors };
    };
    assert.deepEqual(await listed(stated), { price: pro.price, errors: [] });

    const others: [string, StripePrice | null][] = [
      ["amount", { ...stated, unit_amount: amount + 1 }],
      ["currency", { ...stated, currency: "eur" }],
      ["interval", { ...stated, recurring: { ...recurring, interval: "year" } }],
      ["interval count", { ...stated, recurring: { ...recurring, interval_count: 3 } }],
      ["not flat", { ...stated, unit_amount: null }],
      ["missing", null],
    ];
    for (const [why, price] of others) {
      assert.deepEqual(
        await listed(price),
        { price: price && flatPrice(price), errors: [PRICE_MISMATCH_MESSAGE] },
        why,
      );
    }
  });
});
