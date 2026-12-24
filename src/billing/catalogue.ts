// GET /v1/plans: every plan in the catalogue with its limit, whether POST /upgrade accepts it, and the price
// of a plan that can be bought. The price comes from the same lookup the upgrade route makes before it reserves
// (StripeClient.priceForLookupKey), so the listing and checkout read one source. The listing never fails for a price:
// when the deployment cannot read one, the plan is listed with a null price, and POST /upgrade says why it cannot
// start (503) if anyone tries.
//
// The answer is the same for every caller and names no team, customer, subscription or Stripe identifier.
import { PLANS, type PaidPlan, type PlanPrice } from "../domain/plans.js";
import type { Logger } from "../log.js";
import { StripeError, type StripeClient, type StripePrice } from "./stripe.js";

/** The contract's Price schema. */
export type PriceView = PlanPrice;

/** The contract's CataloguePlan schema. */
export interface CataloguePlanView {
  plan: string;
  limit: number | null;
  purchasable: boolean;
  price: PriceView | null;
}

/**
 * A price read from Stripe is reused for this long, so a burst of listings makes one Stripe call per plan. It is also
 * the most a client can be behind: the HTTP freshness lifetime is only what is left of it (see Listing.maxAge).
 */
export const PRICE_CACHE_MS = 60_000;
/** The whole listing waits at most this long on Stripe; a slower lookup lists the plan with a null price. */
export const PRICE_BUDGET_MS = 5_000;
/**
 * The listing's Cache-Control: private, because the request carries a bearer, fresh for `maxAge` seconds, and
 * must-revalidate so no cache serves it stale once that runs out, disconnected or not (RFC 9111 section 5.2.2.2).
 */
export const plansCacheControl = (maxAge: number) => `private, max-age=${maxAge}, must-revalidate`;

/** One listing, and how long a client may reuse it. */
export interface Listing {
  plans: CataloguePlanView[];
  /**
   * Seconds left, rounded down, of the oldest server-cached price in the listing, so a client never holds a price
   * past PRICE_CACHE_MS from when Stripe was read. 0 when a lookup failed (that answer is not kept here either).
   */
  maxAge: number;
}

/** A lookup's answer and when Stripe gave it, on the `elapsed` clock; `at` is null for a failed lookup, never kept. */
interface Read {
  price: PriceView | null;
  at: number | null;
}

/** The log line infra/billing.tf's metric filters count. Changing it changes the alarm. */
export const PRICE_MISMATCH_MESSAGE = "plan price in Stripe is not the one GET /plans states";

const samePrice = (a: PriceView, b: PriceView) =>
  a.amount === b.amount &&
  a.currency === b.currency &&
  a.interval === b.interval &&
  a.interval_count === b.interval_count;

const INTERVALS = new Set(["day", "week", "month", "year"]);

/**
 * The listing's view of a Stripe price: a flat recurring amount, or null. A tiered or metered price has no
 * unit_amount, and a one-time price has no recurring interval; neither can be stated as the contract's Price.
 * Anything else outside the contract's ranges is refused here too, so an odd price lists as null instead of failing
 * the response check with a 500.
 */
export function flatPrice(p: StripePrice): PriceView | null {
  const r = p.recurring;
  if (!r || !INTERVALS.has(r.interval) || !Number.isInteger(r.interval_count) || r.interval_count < 1) return null;
  if (!Number.isInteger(p.unit_amount) || (p.unit_amount as number) < 0) return null;
  if (typeof p.currency !== "string" || !/^[a-z]{3}$/.test(p.currency)) return null;
  return {
    amount: p.unit_amount as number,
    currency: p.currency,
    interval: r.interval as PriceView["interval"],
    interval_count: r.interval_count,
  };
}

/**
 * The price Stripe holds for a plan, as flatPrice gives it. The public GET /plans states plan.price and never asks
 * Stripe, so every caller that reads the price passes it through here: a price that is another one, missing, or not a
 * flat recurring amount is logged as an error, and an alarm fires on that line. A failing logger does not fail an
 * upgrade.
 */
export function checkedPrice(
  logger: Logger,
  plan: PaidPlan,
  found: StripePrice | null,
  fields: Record<string, unknown> = {},
): PriceView | null {
  const price = found ? flatPrice(found) : null;
  if (!price || !samePrice(price, plan.price)) {
    try {
      logger.error(PRICE_MISMATCH_MESSAGE, {
        ...fields,
        plan: plan.id,
        lookup_key: plan.lookupKey,
        stated: plan.price,
        // null: Stripe has no active price under the lookup key, so nobody can buy the plan.
        stripe: found && { unit_amount: found.unit_amount, currency: found.currency, recurring: found.recurring },
      });
    } catch {
      // The caller goes on with Stripe's price either way.
    }
  }
  return price;
}

export interface CatalogueDeps {
  /** Null when the deployment has no Stripe configuration; every price is then null. */
  stripe: StripeClient | null;
  logger: Logger;
  /**
   * Milliseconds on a clock that only moves forward (performance.now() in the app), never the wall clock: a wall-clock
   * step backwards must not make a cached price look younger than it is.
   */
  elapsed: () => number;
}

export class Catalogue {
  /** Answered lookups by lookup_key, a missing price (null) included. A failed lookup is not kept. */
  private readonly cache = new Map<string, { price: PriceView | null; at: number }>();
  /** The lookup in progress for each lookup_key, so concurrent cache misses share one Stripe call. */
  private readonly inFlight = new Map<string, Promise<Read>>();

  constructor(private readonly deps: CatalogueDeps) {}

  async list(): Promise<Listing> {
    const stripe = this.deps.stripe?.bounded(PRICE_BUDGET_MS) ?? null;
    const reads = await Promise.all(
      PLANS.map(async (p) =>
        p.lookupKey !== null && stripe ? this.read(stripe, { ...p, lookupKey: p.lookupKey }) : null,
      ),
    );
    // What is left of the oldest read, clamped to [0, PRICE_CACHE_MS]; a failed read leaves nothing.
    let maxAgeMs = PRICE_CACHE_MS;
    for (const r of reads) {
      if (r) maxAgeMs = Math.min(maxAgeMs, r.at === null ? 0 : Math.max(0, PRICE_CACHE_MS - this.age(r.at)));
    }
    return {
      plans: PLANS.map((p, i) => ({
        plan: p.id,
        limit: p.limit,
        purchasable: p.lookupKey !== null,
        price: reads[i]?.price ?? null,
      })),
      maxAge: Math.floor(maxAgeMs / 1000),
    };
  }

  /**
   * How long ago `at` was. The elapsed clock never runs backwards, but if one ever did, a negative age counts as
   * expired rather than as a younger entry, so neither the cache nor the header can outlive PRICE_CACHE_MS.
   */
  private age(at: number): number {
    const a = this.deps.elapsed() - at;
    return a < 0 ? Infinity : a;
  }

  /** The cached answer while it is fresh; otherwise the lookup in flight for this key, or a new one. */
  private read(stripe: StripeClient, plan: PaidPlan): Promise<Read> {
    const hit = this.cache.get(plan.lookupKey);
    if (hit && this.age(hit.at) < PRICE_CACHE_MS) return Promise.resolve(hit);
    let pending = this.inFlight.get(plan.lookupKey);
    if (!pending) {
      pending = this.lookup(stripe, plan).finally(() => this.inFlight.delete(plan.lookupKey));
      this.inFlight.set(plan.lookupKey, pending);
    }
    return pending;
  }

  private async lookup(stripe: StripeClient, plan: PaidPlan): Promise<Read> {
    let found: StripePrice | null;
    try {
      found = await stripe.priceForLookupKey(plan.lookupKey);
    } catch (e) {
      // Any failure, the SSM read of the key included: the plan is listed without a price and the next listing asks
      // again. The message names the call and Stripe's reason; it never carries the key.
      this.deps.logger.error("plan price lookup failed", {
        plan: plan.id,
        ...(e instanceof StripeError ? { status: e.status, code: e.code } : {}),
        detail: e instanceof Error ? e.message : String(e),
      });
      return { price: null, at: null };
    }
    const price = checkedPrice(this.deps.logger, plan, found);
    // Stamped when Stripe answered, so the freshness the client is given counts the time the call took.
    const read = { price, at: this.deps.elapsed() };
    this.cache.set(plan.lookupKey, read);
    return read;
  }
}
