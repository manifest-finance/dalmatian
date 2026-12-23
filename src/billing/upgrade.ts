// The upgrade routes' decisions (POST and GET
// /v1/teams/{team}/upgrade), and the Billing Portal. The store's conditional writes keep these safe against a
// concurrent request or webhook: every transition is on the state read, and the reservation is on the billing
// version, so a writer that loses re-reads instead of overwriting.
//
// The subscription sync itself is the webhook's: when Stripe reports a session complete here, the attempt
// moves to `processing`, and the `checkout.session.completed` event Stripe sends for the same session syncs it.
import {
  isLive,
  isTerminal,
  newAttemptId,
  type Attempt,
  type AttemptFields,
  type AttemptState,
  type BillingRecord,
  type SubscriptionStatus,
} from "../domain/billing.js";
import { createHash } from "node:crypto";
import type { PaidPlan } from "../domain/plans.js";
import { ApiError } from "../errors.js";
import type { Logger } from "../log.js";
import type { BillingStore } from "../store/types.js";
import { checkedPrice } from "./catalogue.js";
import { isRetryable, StripeError, type StripeCheckoutSession, type StripeClient } from "./stripe.js";

/** A `reserving` attempt older than this cannot still have a live request (the API Lambda's timeout is 29 s). */
export const RESERVATION_STALE_MS = 60_000;
/** Checkout Sessions are created to expire this long after reservation. */
export const SESSION_TTL_MS = 3600_000;
/** A pending link is handed out again only while it has more than this left. */
export const REUSE_MARGIN_MS = 5 * 60_000;
/** Create calls per request, all with the same frozen parameters and idempotency key. */
export const CREATE_ATTEMPTS = 3;
/**
 * Every Stripe call a request makes, and the backoff between them, fits in this much time from the moment the
 * route starts its billing work. The API Lambda is killed at 29 s; the rest covers the authentication and team
 * reads before, and the attempt write and response after, so the route always gets to answer (a 503 at worst).
 */
export const REQUEST_BUDGET_MS = 20_000;
/** A create retry is made only if at least this much of the budget would be left for the call itself. */
export const MIN_CALL_MS = 1_000;
/**
 * The create with the requester's email is cut off after this long. If the client's own timer cuts it off or
 * Stripe refuses it, the request deadline moves out by the time it and its log line took, up to
 * EMAIL_CREATE_TIMEOUT_MS + EMAIL_CREATE_CREDIT_SLACK_MS, and the Customer is created without the email. The rest of
 * the request then has the budget it would have had without an email.
 */
export const EMAIL_CREATE_TIMEOUT_MS = 2_000;
/**
 * The most the deadline credit may exceed EMAIL_CREATE_TIMEOUT_MS by: a timer delivered late, and the fallback's log
 * line. Anything beyond it comes out of the rest of the request. The configured Stripe deadline is therefore at most
 * REQUEST_BUDGET_MS + EMAIL_CREATE_TIMEOUT_MS + this (22.25 s) after the billing work starts. That bounds the
 * deadline, not elapsed time: each call is cut off by an event-loop timer, so a stalled loop can deliver the last
 * abort late and the route can answer somewhat after 22.25 s.
 */
export const EMAIL_CREATE_CREDIT_SLACK_MS = 250;
/** The Retry-After an attempt that is still reserving answers with. */
export const RETRY_AFTER_SECONDS = 2;

export const customerKey = (team: string) => `customer-${team}`;
/**
 * The key for a Customer created with the requester's email: one per team and address, so a request with
 * another address (or none) never reuses a key with different parameters, which Stripe would refuse. The colons keep
 * it out of customerKey's namespace: a team slug cannot contain one (TEAM_SLUG), so no team's plain key can equal
 * another team's email key. The address is hashed so the key stays short and does not spell it out.
 */
export const customerEmailKey = (team: string, email: string) =>
  `customer-email:${team}:${createHash("sha256").update(email).digest("hex").slice(0, 16)}`;
export const checkoutKey = (attemptId: string) => `upgrade-${attemptId}`;

/** The upgrade resource, as the contract's Upgrade schema. */
export interface UpgradeView {
  upgrade_id: string;
  plan: string;
  url: string | null;
  expires_at: string | null;
  state: AttemptState;
}

/** The contract's Subscription schema: the owner subscription's billing state, as last synced. */
export interface SubscriptionView {
  plan: string | null;
  status: SubscriptionStatus;
  current_period_end: string | null;
  /** When a scheduled cancellation ends the subscription; null when none is scheduled. */
  cancels_at: string | null;
  /** Whether it renews at current_period_end: active or trialing, with no cancellation scheduled. */
  renews: boolean;
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

/**
 * The subscription that owns, or last owned, the team's paid plan; null when none ever did. Read-only: it reports
 * the billing record the webhook's sync wrote and calls nothing. The owner is kept after it stops being live, so a
 * canceled subscription still shows, and a duplicate never does, because it never becomes the owner.
 */
export const subscriptionView = (b: BillingRecord): SubscriptionView | null =>
  b.ownerSubscriptionId === null || b.ownerStatus === null
    ? null
    : {
        plan: b.plan,
        status: b.ownerStatus,
        current_period_end: iso(b.currentPeriodEnd),
        cancels_at: iso(b.cancelsAt),
        renews: (b.ownerStatus === "active" || b.ownerStatus === "trialing") && b.cancelsAt === null,
      };

export const upgradeView = (a: Attempt): UpgradeView => ({
  upgrade_id: a.id,
  plan: a.plan,
  url: a.url,
  expires_at: a.expiresAt === null ? null : new Date(a.expiresAt).toISOString(),
  state: a.state,
});

const ownerLive = (b: BillingRecord) => b.ownerSubscriptionId !== null && isLive(b.ownerStatus);

/**
 * The message of POST /upgrade's refusal when the deployment takes no new checkouts. The CLI matches it exactly
 * (lookout-skills cli/src/commands/upgrade.ts) to say no upgrade was started, so it must not change on its own.
 */
export const BILLING_OFF = "billing is not configured on this deployment";

/** POST /upgrade's 503: code internal, as the contract documents it. */
const unavailable = (message: string) => new ApiError("internal", message, undefined, { status: 503 });

/** upgrade_in_progress names the attempt, with its state, whenever there is one; Retry-After while it is reserving. */
const inProgress = (a: Attempt | null) =>
  new ApiError(
    "upgrade_in_progress",
    a ? `an upgrade is already ${a.state} for this team` : "another request is starting an upgrade for this team",
    a ? { upgrade_id: a.id, state: a.state } : undefined,
    a?.state === "reserving" ? { headers: { "retry-after": String(RETRY_AFTER_SECONDS) } } : {},
  );

const alreadySubscribed = () =>
  new ApiError(
    "already_subscribed",
    "the team already has a live subscription; cancel it, update the card or view invoices through POST /billing-portal",
  );

export interface UpgradesDeps {
  store: BillingStore;
  /** Null when the deployment has no Stripe configuration. */
  stripe: StripeClient | null;
  /** The static "return to your terminal" page Checkout and the portal send the person back to. */
  returnUrl: string | null;
  /**
   * New checkouts are paused (LOOKOUT_CHECKOUT_PAUSED): start refuses with the 503 an unconfigured deployment gives,
   * whose message the CLI reads as "no upgrade was started". The portal and status keep their Stripe client.
   */
  checkoutPaused?: boolean;
  logger: Logger;
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * The webhook's subscription sync (src/billing/webhook.ts createBillingSync). Recovery calls it for a stale
   * reservation whose session it finds paid, so the request answers from the synced ownership (already_subscribed)
   * rather than waiting for the webhook. Absent: the attempt stays processing until the webhook syncs it.
   */
  sync?: ((stripe: StripeClient, team: string, subscriptionId: string) => Promise<unknown>) | null;
}

export class Upgrades {
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: UpgradesDeps) {
    this.sleep = deps.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  }

  private configured(): { stripe: StripeClient; returnUrl: string } | null {
    const { stripe, returnUrl } = this.deps;
    return stripe && returnUrl ? { stripe, returnUrl } : null;
  }

  private logStripe(what: string, team: string, e: StripeError) {
    // The message names the call and Stripe's reason; it never carries the key.
    this.deps.logger.error("stripe call failed", { what, team, status: e.status, code: e.code, detail: e.message });
  }

  /**
   * POST /upgrade: the team's current attempt, created by this request or the pending one handed out again (both
   * 201). Throws already_subscribed, upgrade_in_progress, or a 503 when Stripe cannot be reached. `email` is the
   * requester's, from their identity; empty when it has none (a team token, or a WorkOS token without the claim). It
   * is used only if this request creates the team's Customer.
   */
  async start(team: string, plan: PaidPlan, createdBy: string, email: string): Promise<Attempt> {
    const cfg = this.configured();
    if (!cfg) {
      this.deps.logger.error("upgrade refused: Stripe is not configured", { team });
      throw unavailable(BILLING_OFF);
    }
    if (this.deps.checkoutPaused) {
      // Before any store write or Stripe call, so nothing is reserved or charged.
      this.deps.logger.info("upgrade refused: new checkouts are paused", { team });
      throw unavailable(BILLING_OFF);
    }
    const deadline = this.deps.now() + REQUEST_BUDGET_MS;
    try {
      return await this.startWith(cfg.stripe, cfg.returnUrl, team, plan, createdBy, email, deadline);
    } catch (e) {
      if (!(e instanceof StripeError)) throw e;
      this.logStripe("start upgrade", team, e);
      throw unavailable("the payment provider could not be reached; try again shortly");
    }
  }

  /** `root`: the unbounded client; each phase takes a client bounded by the deadline that applies to it. */
  private async startWith(
    root: StripeClient,
    returnUrl: string,
    team: string,
    plan: PaidPlan,
    createdBy: string,
    email: string,
    deadline: number,
  ): Promise<Attempt> {
    let stripe = root.bounded(deadline - this.deps.now());
    // Step 6 goes back to step 2 once if the reservation loses its condition.
    for (let round = 0; round < 2; round++) {
      let billing = await this.deps.store.get(team);
      if (ownerLive(billing)) throw alreadySubscribed();
      let customerId: string;
      if (billing.customerId) {
        customerId = billing.customerId;
      } else {
        const made = await this.ensureCustomer(root, stripe, team, email, deadline);
        customerId = made.customerId;
        stripe = made.stripe;
        deadline = made.deadline;
      }

      const current = billing.currentAttemptId
        ? await this.deps.store.getAttempt(team, billing.currentAttemptId)
        : null;
      const settled = await this.settleCurrent(stripe, team, current, customerId, plan.id);
      if (settled) return settled;

      // Settling and the Customer write may have moved the version; the reservation commits on a fresh read, and
      // itself refuses ("blocked") while an owner is live or the current attempt is not terminal.
      billing = await this.deps.store.get(team);
      if (ownerLive(billing)) throw alreadySubscribed();

      const price = await stripe.priceForLookupKey(plan.lookupKey);
      // A difference does not stop the sale: Stripe's page shows the person the amount before they pay.
      checkedPrice(this.deps.logger, plan, price, { team });
      if (!price) {
        throw unavailable(`plan ${plan.id} cannot be bought yet`);
      }
      const id = newAttemptId();
      const reservedAt = this.deps.now();
      const request = checkoutRequest({
        team,
        attemptId: id,
        customerId,
        priceId: price.id,
        reservedAt,
        returnUrl,
      });
      const r = await this.deps.store.reserve(
        { id, team, plan: plan.id, request, reservedAt, createdBy },
        billing.version,
      );
      // The team was deleted after the route found it: it is gone, as the next request would say.
      if (r === "gone") throw new ApiError("not_found", "team not found");
      if (r === "reserved") {
        const reserved = await this.deps.store.getAttempt(team, id);
        if (!reserved) throw new Error(`attempt ${id} vanished after its reservation`);
        return this.create(stripe, reserved, deadline);
      }
    }
    // A concurrent request won the reservation twice; the contract names no attempt for this case.
    throw inProgress(null);
  }

  /**
   * GET /upgrade: the current attempt, resolved from Stripe when the clock alone cannot say. Null: none yet. When
   * Stripe cannot be asked, the stored state is reported unchanged and the next poll tries again.
   */
  async status(team: string): Promise<Attempt | null> {
    const billing = await this.deps.store.get(team);
    if (!billing.currentAttemptId) return null;
    const a = await this.deps.store.getAttempt(team, billing.currentAttemptId);
    if (!a) return null;
    const now = this.deps.now();
    const pastDeadline = a.state === "pending" && a.expiresAt !== null && a.expiresAt <= now;
    const staleReservation = a.state === "reserving" && now - a.reservedAt > RESERVATION_STALE_MS;
    if (!pastDeadline && !staleReservation) return a;
    const cfg = this.configured();
    if (!cfg) return a;
    const stripe = cfg.stripe.bounded(REQUEST_BUDGET_MS);
    try {
      if (staleReservation) return await this.recover(stripe, team, a, billing.customerId);
      // Never "expired" from the clock alone: a link paid just before its deadline must not read as expired.
      const s = await stripe.getSession(sessionOf(a));
      return s ? await this.applySession(team, a, s) : a;
    } catch (e) {
      if (!(e instanceof StripeError)) throw e;
      this.logStripe("resolve upgrade status", team, e);
      return a;
    }
  }

  /** POST /billing-portal: a portal URL for the team's Customer. */
  async portal(team: string): Promise<string> {
    const billing = await this.deps.store.get(team);
    if (!billing.customerId) {
      throw new ApiError("validation_failed", "this team has no billing account yet; start an upgrade first");
    }
    const cfg = this.configured();
    // The contract documents no 503 here: an unconfigured deployment or a Stripe failure is a 500 internal.
    if (!cfg) throw new Error("billing portal: Stripe is not configured");
    const stripe = cfg.stripe.bounded(REQUEST_BUDGET_MS);
    try {
      // Only the code-defined configuration (infra/account/stripe.tf). Without it Stripe would use the account's
      // default, whose actions are whatever the Dashboard last saved, so a missing one is a failure, not a fallback.
      // Exactly one: metadata is not unique in Stripe, and a second marked configuration (a manual copy, a leftover)
      // could allow actions the managed one does not. Which one Stripe lists first is no basis for choosing.
      const configurations = await stripe.portalConfigurations();
      if (configurations.length !== 1) {
        const why =
          configurations.length === 0
            ? "no Dalmatian portal configuration"
            : "more than one Dalmatian portal configuration";
        this.deps.logger.error(`billing portal refused: ${why} in Stripe`, { team, configurations });
        throw new Error(`billing portal: ${why} in Stripe`);
      }
      return await stripe.createPortalSession(billing.customerId, cfg.returnUrl, configurations[0]);
    } catch (e) {
      if (e instanceof StripeError) this.logStripe("billing portal", team, e);
      throw e;
    }
  }

  /**
   * One Customer per team; the first id stored wins. Created with the requester's email when the identity
   * has one, so Checkout opens with it filled in; an existing Customer is never updated.
   *
   * The create with the email gets its own EMAIL_CREATE_TIMEOUT_MS. If Stripe refuses it as sent (a non-retryable
   * 4xx, such as an address it does not accept) or the client's timer cuts it off, the Customer is created without
   * the email, and the request deadline moves out by the time the failed create and its log line took, capped at
   * EMAIL_CREATE_TIMEOUT_MS + EMAIL_CREATE_CREDIT_SLACK_MS: the create without it, and every call after, get the
   * budget they would have had with no email at all, less any time past that cap. A create cut off at its limit may
   * still have completed in Stripe; that Customer is then never stored, an unused Customer with no log line.
   * Any other failure (a network error while its timer runs, however close to the limit, a lock, a rate
   * limit, a 5xx) gets no second create and is reported like the create without an email would be: a 503 that a later
   * request can retry under the same key.
   *
   * Returns the Customer and the client and deadline the rest of the request uses.
   */
  private async ensureCustomer(
    root: StripeClient,
    stripe: StripeClient,
    team: string,
    email: string,
    deadline: number,
  ): Promise<{ customerId: string; stripe: StripeClient; deadline: number }> {
    const wanted = email.trim();
    let created: string;
    let client = stripe;
    let until = deadline;
    if (wanted) {
      const began = this.deps.now();
      const limit = Math.min(EMAIL_CREATE_TIMEOUT_MS, deadline - began);
      try {
        created = await root.bounded(limit).createCustomer(team, customerEmailKey(team, wanted), wanted);
      } catch (e) {
        // Only the client's own timer counts as the cut-off. A network error while it is still running is reported,
        // as without an email, whenever it arrives.
        const timedOut = e instanceof StripeError && e.timedOut;
        if (refusedAsSent(e) || timedOut) {
          this.logEmailCreateFailed(team, e as StripeError);
          // Measured after the log line, so its time is credited too, and capped so the worst case stays bounded.
          const credit = Math.min(this.deps.now() - began, limit + EMAIL_CREATE_CREDIT_SLACK_MS);
          until = deadline + credit;
          client = root.bounded(until - this.deps.now());
          created = await client.createCustomer(team, customerKey(team));
        } else {
          throw e;
        }
      }
    } else {
      created = await stripe.createCustomer(team, customerKey(team));
    }
    const stored = await this.deps.store.setCustomer(team, created);
    if (stored !== created) this.deps.logger.info("unused Stripe customer", { team, customer: created, stored });
    return { customerId: stored, stripe: client, deadline: until };
  }

  /** No message: Stripe's refusal can quote the address. A failing logger does not fail the upgrade either. */
  private logEmailCreateFailed(team: string, e: StripeError) {
    try {
      this.deps.logger.error(EMAIL_CREATE_FAILED, { team, status: e.status, code: e.code });
    } catch {
      // The diagnostic is optional.
    }
  }

  /**
   * Step 5: decides from the current attempt. Returns a pending attempt to hand out again, or null when the team is
   * free to reserve; throws upgrade_in_progress otherwise. A stale reservation is recovered, then decided again once.
   */
  private async settleCurrent(
    stripe: StripeClient,
    team: string,
    current: Attempt | null,
    customerId: string,
    plan: string,
  ): Promise<Attempt | null> {
    let a = current;
    for (let pass = 0; pass < 2; pass++) {
      if (!a || isTerminal(a.state)) return null;
      const now = this.deps.now();
      if (a.state === "processing") throw inProgress(a);
      if (a.state === "reserving") {
        if (now - a.reservedAt <= RESERVATION_STALE_MS || pass > 0) throw inProgress(a);
        a = await this.recover(stripe, team, a, customerId);
        continue;
      }
      // pending
      if (a.plan === plan && a.expiresAt !== null && a.expiresAt - now > REUSE_MARGIN_MS) return a;
      a = await this.expire(stripe, team, a);
      if (a.state === "expired") return null;
      // Paid before it could be expired (or Stripe has no answer yet): answer with that attempt, never a new one.
      throw inProgress(a);
    }
    return null;
  }

  /**
   * Expires a replaced attempt's session, then reads the session back: the expire call fails once the session is
   * complete, so its final status, not the call's result, decides the attempt (`pending`).
   */
  private async expire(stripe: StripeClient, team: string, a: Attempt): Promise<Attempt> {
    const id = sessionOf(a);
    try {
      await stripe.expireSession(id);
    } catch (e) {
      // A refusal means the session is no longer open; the read below says what it is instead.
      if (!(e instanceof StripeError) || isRetryable(e)) throw e;
    }
    const s = await stripe.getSession(id);
    return s ? this.applySession(team, a, s) : a;
  }

  /**
   * Recovery of a stale reservation: never creates a session, only looks for the
   * one the dead request may have created, by its attempt id in the Customer's sessions since the reservation.
   */
  private async recover(stripe: StripeClient, team: string, a: Attempt, customerId: string | null): Promise<Attempt> {
    const since = Math.floor(a.reservedAt / 1000) - RESERVATION_STALE_MS / 1000;
    const sessions = customerId ? await stripe.listSessions(customerId, since) : [];
    const found = sessions.find((s) => s.metadata?.attempt_id === a.id);
    if (found) {
      const moved = await this.applySession(team, a, found);
      // Recovery found the session complete: the session's subscription is synced. A takeover then leaves the
      // attempt complete and the owner live, so POST answers already_subscribed and GET reports the new plan.
      if (found.status === "complete" && found.subscription && this.deps.sync) {
        try {
          await this.deps.sync(stripe, team, found.subscription);
        } catch (e) {
          // The commit, if any, stands; the webhook's own event for the session finishes what is left.
          this.deps.logger.error("upgrade recovery: subscription sync failed", {
            team,
            attempt: a.id,
            subscription: found.subscription,
            detail: (e as Error).message,
          });
        }
        return (await this.deps.store.getAttempt(team, a.id)) ?? moved;
      }
      return moved;
    }
    this.deps.logger.info("abandoned upgrade reservation", { team, attempt: a.id });
    return this.move(team, a, "abandoned", {});
  }

  /** Moves an attempt to what its session's status says. */
  private async applySession(team: string, a: Attempt, s: StripeCheckoutSession): Promise<Attempt> {
    if (s.status === "expired") {
      const moved = await this.move(team, a, "expired", { sessionId: s.id });
      if (moved.state === "expired") await this.completeExpiry(team, moved.id);
      return moved;
    }
    if (s.status === "complete") {
      if (a.state !== "reserving" && a.state !== "pending") return a;
      return this.move(team, a, "processing", { sessionId: s.id, subscriptionId: s.subscription });
    }
    if (a.state === "reserving")
      return this.move(team, a, "pending", { sessionId: s.id, url: s.url, expiresAt: s.expires_at * 1000 });
    return a;
  }

  /** A route transition on the state read. Losing it means a webhook or another request moved the attempt first. */
  private async move(team: string, a: Attempt, to: AttemptState, fields: AttemptFields): Promise<Attempt> {
    if (a.state === to) return a;
    if (to === "expired" && a.state !== "reserving" && a.state !== "pending") return a;
    const r = await this.deps.store.transitionAttempt(team, a.id, a.state, to, fields, this.deps.now());
    return r.ok ? r.attempt : (r.attempt ?? a);
  }

  /**
   * A takeover may have queued this expiry for the webhook (decideSync, pending actions). The session is expired
   * now, so the action is done; completing it keeps the webhook from repeating it. A no-op when none is queued.
   */
  private async completeExpiry(team: string, attemptId: string): Promise<void> {
    const billing = await this.deps.store.get(team);
    for (const action of billing.pendingActions) {
      if (action.kind === "expire_session" && action.attemptId === attemptId)
        await this.deps.store.completeAction(team, action);
    }
  }

  /**
   * Step 7: creates the session from the frozen request, retrying a network error, lock, rate limit or 5xx with the
   * same parameters and key, so Stripe replays the first session rather than making a second. If every call fails,
   * the attempt stays `reserving`, and recovery settles it once it is stale. `stripe` is the request's bounded
   * client, so each call is cut off at the request deadline, and a retry is made only while its backoff and a
   * useful call still fit before it.
   */
  private async create(stripe: StripeClient, a: Attempt, deadline: number): Promise<Attempt> {
    for (let i = 0; ; i++) {
      try {
        return await this.applySession(a.team, a, await stripe.createSession(a.request, checkoutKey(a.id)));
      } catch (e) {
        const backoff = 250 * 2 ** i;
        if (!isRetryable(e) || i + 1 >= CREATE_ATTEMPTS || this.deps.now() + backoff + MIN_CALL_MS > deadline) throw e;
        await this.sleep(backoff);
      }
    }
  }
}

/** Logged when the create with the email is refused or times out (status 0) and the Customer is created without it. */
export const EMAIL_CREATE_FAILED = "customer create with email failed; creating the Customer without the email";

/**
 * Stripe refused the request as sent: a 4xx other than the retryable lock (409) and rate limit (429). The Customer
 * create makes one attempt either way; a 409 or 429 there is a 503 that the caller may retry under the same key. The
 * test is by status only: an idempotency-key mismatch that Stripe reports as a 400 would count as refused too.
 */
const refusedAsSent = (e: unknown): e is StripeError =>
  e instanceof StripeError && e.status >= 400 && e.status < 500 && !isRetryable(e);

const sessionOf = (a: Attempt): string => {
  if (!a.sessionId) throw new Error(`attempt ${a.id} is ${a.state} with no session`);
  return a.sessionId;
};

/** The Checkout Session parameters, computed once and frozen in the attempt. */
export function checkoutRequest(p: {
  team: string;
  attemptId: string;
  customerId: string;
  priceId: string;
  reservedAt: number;
  returnUrl: string;
}): Record<string, string> {
  return {
    mode: "subscription",
    customer: p.customerId,
    // Card only, so a completed session is already paid.
    "payment_method_types[0]": "card",
    "line_items[0][price]": p.priceId,
    "line_items[0][quantity]": "1",
    client_reference_id: p.team,
    "metadata[team]": p.team,
    "metadata[attempt_id]": p.attemptId,
    "subscription_data[metadata][team]": p.team,
    "subscription_data[metadata][attempt_id]": p.attemptId,
    expires_at: String(Math.floor((p.reservedAt + SESSION_TTL_MS) / 1000)),
    success_url: p.returnUrl,
    cancel_url: p.returnUrl,
  };
}
