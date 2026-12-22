// The plan catalogue. A plan id maps to its monitor limit and, for a paid plan, the Stripe price's
// `lookup_key`. Application code never holds price ids: the billing client finds a price by its lookup key, so
// staging and production differ only in their Stripe keys. The plans and limits are the launch pricing:
// personal is free for 10 monitors and pro is $99 a month for 100; the price itself lives in Stripe.

export interface Plan {
  id: string;
  /** Monitors the plan admits; null is unlimited. */
  limit: number | null;
  /** The Stripe price's lookup_key; null for a plan nobody can buy. */
  lookupKey: string | null;
}

export interface PaidPlan extends Plan {
  lookupKey: string;
}

/** What a team opened without a login gets until a person claims it (src/domain/unclaimed.ts). */
export const UNCLAIMED_PLAN: Plan = { id: "unclaimed", limit: 3, lookupKey: null };

/** Every plan Dalmatian knows. `personal` is what a person gets before any upgrade (src/domain/personal.ts). */
export const PLANS: readonly Plan[] = [
  UNCLAIMED_PLAN,
  { id: "personal", limit: 10, lookupKey: null },
  { id: "pro", limit: 100, lookupKey: "lookout_pro_monthly" },
];

export const PERSONAL_PLAN = PLANS.find((p) => p.id === "personal")!;

const isPaid = (p: Plan): p is PaidPlan => p.lookupKey !== null;

/** The paid plan with this id, or null when the id is unknown or names a plan nobody can buy. */
export function paidPlan(id: string): PaidPlan | null {
  const p = PLANS.find((x) => x.id === id);
  return p && isPaid(p) ? p : null;
}

/** The paid plan a Stripe price's lookup_key stands for, or null when no plan uses that key. */
export function planForLookupKey(lookupKey: string): PaidPlan | null {
  return PLANS.filter(isPaid).find((p) => p.lookupKey === lookupKey) ?? null;
}
