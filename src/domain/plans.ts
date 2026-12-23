// The plan catalogue. A plan id maps to its monitor limit and, for a paid plan, the Stripe price's
// `lookup_key`. Application code never holds price ids: the billing client finds a price by its lookup key, so
// staging and production differ only in their Stripe keys. The plans and limits are the launch pricing:
// personal is free for 10 monitors and pro is $99 a month for 100.
//
// Stripe charges its own price. `price` here is what the public GET /plans states, which must not call Stripe. A test
// holds it to the price infra/account creates (test/unit/public.test.ts). The billing sweeper compares it with Stripe
// every hour, as do GET /v1/plans and POST /upgrade when they read the price, and a difference raises an alarm
// (checkedPrice in src/billing/catalogue.ts).

/** A flat recurring price. */
export interface PlanPrice {
  /** In the currency's smallest unit, as Stripe's unit_amount. */
  amount: number;
  currency: string;
  interval: "day" | "week" | "month" | "year";
  interval_count: number;
}

export interface Plan {
  id: string;
  /** What a person calls the plan; the pricing page uses the same names. */
  name: string;
  /** What GET /plans says about it. */
  description: string;
  /** Monitors the plan admits; null is unlimited. */
  limit: number | null;
  /** The Stripe price's lookup_key; null for a plan nobody can buy. */
  lookupKey: string | null;
  price: PlanPrice;
}

export interface PaidPlan extends Plan {
  lookupKey: string;
}

const usdMonthly = (amount: number): PlanPrice => ({ amount, currency: "usd", interval: "month", interval_count: 1 });

/** What a team opened without a login gets until a person claims it (src/domain/unclaimed.ts). */
export const UNCLAIMED_PLAN: Plan = {
  id: "unclaimed",
  name: "Unclaimed",
  description:
    "What an agent opens without a sign-in. A person claims it within 14 days to keep it, which moves it to Free. Until then it cannot watch function calls, use a webhook channel or be upgraded.",
  limit: 3,
  lookupKey: null,
  price: usdMonthly(0),
};

/** Every plan Dalmatian knows. `personal` is what a person gets before any upgrade (src/domain/personal.ts). */
export const PLANS: readonly Plan[] = [
  UNCLAIMED_PLAN,
  {
    id: "personal",
    name: "Free",
    description: "What every person who signs in starts on.",
    limit: 10,
    lookupKey: null,
    price: usdMonthly(0),
  },
  {
    id: "pro",
    name: "Pro",
    description: "The paid plan. It differs from Free only in the number of monitors.",
    limit: 100,
    lookupKey: "lookout_pro_monthly",
    price: usdMonthly(9900),
  },
];

export const PERSONAL_PLAN = PLANS.find((p) => p.id === "personal")!;

export const isPaid = (p: Plan): p is PaidPlan => p.lookupKey !== null;

/** The paid plan with this id, or null when the id is unknown or names a plan nobody can buy. */
export function paidPlan(id: string): PaidPlan | null {
  const p = PLANS.find((x) => x.id === id);
  return p && isPaid(p) ? p : null;
}

/** The paid plan a Stripe price's lookup_key stands for, or null when no plan uses that key. */
export function planForLookupKey(lookupKey: string): PaidPlan | null {
  return PLANS.filter(isPaid).find((p) => p.lookupKey === lookupKey) ?? null;
}
