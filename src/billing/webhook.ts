// POST /webhooks/stripe. Verification comes first: an unsigned, stale, tampered or malformed
// delivery is answered 400 with no detail and changes nothing. A verified event is reduced to one key and never
// applied from its contents:
//
// - checkout.session.completed, .async_payment_succeeded and .async_payment_failed, customer.subscription.* and
//   invoice.paid / .payment_failed name a subscription, and lead to a subscription sync (src/billing/sync.ts), with
//   any open cleanup of that subscription resumed first and the decision's follow-up actions run after the commit;
// - checkout.session.expired moves the attempt in its metadata from reserving or pending to expired;
// - refund.updated and refund.failed lead to the cleanup row named by metadata.cleanup, which is reopened if a refund
//   failed after it was done, and resumed.
//
// The team and attempt come from metadata Dalmatian set itself. An event without it, for a team that does not exist or
// for an object Stripe does not have is logged and answered 200, and changes nothing. Anything that should succeed
// on a retry (a lost condition, a Stripe error, a failed cleanup step or follow-up) is answered 500 so Stripe resends
// the event; the sync is idempotent, so a resend is harmless.
import { ATTEMPT_ID, UnknownPriceError, type Attempt, type FollowUp, type PendingAction } from "../domain/billing.js";
import { warn, type Logger } from "../log.js";
import type { BillingStore } from "../store/types.js";
import { onCleanupRefundEvent, resumeCleanup, type CleanupDeps } from "./cleanup.js";
import { verifyStripeSignature } from "./signature.js";
import { fetchSnapshot, fetchStatus, TeamMismatchError, UnknownObjectError } from "./snapshot.js";
import type { StripeCheckoutSession, StripeClient, StripeMode } from "./stripe.js";
import { SyncContendedError, syncSubscription } from "./sync.js";

/** The subscribed events (infra/account/stripe.tf). Anything else is acknowledged and ignored. */
export const SYNC_EVENTS: ReadonlySet<string> = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "invoice.paid",
  "invoice.payment_failed",
]);
export const SESSION_EXPIRED = "checkout.session.expired";
export const REFUND_EVENTS: ReadonlySet<string> = new Set(["refund.updated", "refund.failed"]);

/** A reserving attempt younger than this may still have a live request creating its session (recovery). */
export const RESERVATION_GRACE_MS = 60_000;

export interface StripeWebhookDeps {
  store: BillingStore;
  /** Resolved on first use, so a deployment without Stripe configured still starts; a failure answers 500. */
  stripe: () => Promise<StripeClient>;
  secret: () => Promise<string>;
  /**
   * LOOKOUT_STRIPE_MODE. When set, an event whose livemode says the other mode is answered 500 before anything reads
   * it, so Stripe retries it until a container of the right mode takes it (docs/self-hosting.md).
   */
  mode?: StripeMode | null;
  logger: Logger;
  now?: () => number;
}

export interface WebhookResult {
  status: 200 | 400 | 500;
  /** For the log line only; never sent to the caller. */
  outcome: string;
}

interface StripeEvent {
  id: string;
  type: string;
  livemode?: unknown;
  data: { object: Record<string, unknown> };
}

function parseEvent(raw: Buffer): StripeEvent | null {
  let v: unknown;
  try {
    v = JSON.parse(raw.toString("utf8"));
  } catch {
    return null;
  }
  const e = v as Partial<StripeEvent> | null;
  if (!e || typeof e !== "object" || typeof e.id !== "string" || typeof e.type !== "string") return null;
  const obj = e.data?.object;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  return e as StripeEvent;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const meta = (o: unknown, key: string): string | null =>
  o && typeof o === "object" ? str((o as { metadata?: Record<string, unknown> }).metadata?.[key]) : null;

/**
 * The subscription and team a sync event names. An invoice carries both under parent.subscription_details in the
 * API versions since 2025-03-31, and as subscription / subscription_details before; the endpoint has no pinned
 * version, so both are read.
 */
function syncKey(type: string, obj: Record<string, unknown>): { subscription: string | null; team: string | null } {
  if (type.startsWith("checkout.session.")) return { subscription: str(obj.subscription), team: meta(obj, "team") };
  if (type.startsWith("customer.subscription.")) return { subscription: str(obj.id), team: meta(obj, "team") };
  const parent = (obj.parent as { subscription_details?: Record<string, unknown> } | undefined)?.subscription_details;
  const legacy = obj.subscription_details as Record<string, unknown> | undefined;
  return {
    subscription: str(parent?.subscription) ?? str(obj.subscription),
    team: meta(parent, "team") ?? meta(legacy, "team"),
  };
}

/** Raised for a condition Stripe should retry: the webhook answers 500. */
class RetryLater extends Error {}

/**
 * The subscription sync with its surroundings:
 * resume an open cleanup of S, run the versioned sync, then the decision's follow-up actions. The webhook calls it for
 * every sync event, and the upgrade routes for a stale reservation whose session recovery finds paid. Throws
 * SyncContendedError, UnknownPriceError, UnknownObjectError, TeamMismatchError or a Stripe error; a failed follow-up
 * throws after the commit, and stays in pendingActions for the next sync of the team.
 */
export function createBillingSync(deps: { store: BillingStore; logger: Logger; now?: () => number }) {
  const { store, logger } = deps;
  const now = deps.now ?? Date.now;
  const cleanupDeps = (stripe: StripeClient): CleanupDeps => ({ store, stripe, logger, now });

  // --- Follow-up actions (ownership rule 2d), kept in pendingActions until each is done -------------

  const cancelOwner = async (
    stripe: StripeClient,
    team: string,
    action: PendingAction & { kind: "cancel_subscription" },
  ) => {
    const sub = await stripe.getSubscription(action.subscriptionId);
    if (sub && sub.status !== "canceled") await stripe.cancelSubscription(action.subscriptionId);
    await store.completeAction(team, action);
    logger.info("billing: canceled a superseded owner", { team, subscription: action.subscriptionId });
  };

  /** The reserving attempt's session, found the way reservation recovery finds it; undefined while it is too young. */
  const recoverSession = async (
    stripe: StripeClient,
    team: string,
    attemptId: string,
    reservedAt: number,
  ): Promise<StripeCheckoutSession | null | undefined> => {
    if (now() - reservedAt <= RESERVATION_GRACE_MS) return undefined;
    const customer = (await store.get(team)).customerId;
    if (!customer) return null;
    const created = Math.floor((reservedAt - RESERVATION_GRACE_MS) / 1000);
    return (await stripe.listSessions(customer, created)).find((s) => s.metadata?.attempt_id === attemptId) ?? null;
  };

  /**
   * Expires a superseded attempt's session under the route's expiry rules: expire, then retrieve, and let the
   * session's final status decide. A session that was paid first moves the attempt to processing and syncs its
   * subscription, which is then a duplicate.
   */
  const expireSuperseded = async (
    stripe: StripeClient,
    team: string,
    action: PendingAction & { kind: "expire_session" },
    depth: number,
  ) => {
    const attempt = await store.getAttempt(team, action.attemptId);
    if (!attempt || (attempt.state !== "reserving" && attempt.state !== "pending")) {
      // Past expiry. An earlier run of this action may have moved the attempt to processing (its session was paid
      // first) and failed before its subscription's sync committed, or after that sync recorded a duplicate whose
      // cleanup then failed. The action stayed queued for exactly that, so a retry finishes the sync, which resumes
      // an open cleanup first, before the action is done. Any other state needs nothing more.
      const reconcile = attempt !== null && (attempt.state === "processing" || attempt.state === "duplicate");
      const subscriptionId = reconcile ? await subscriptionOf(stripe, attempt) : null;
      if (subscriptionId !== null) await syncFlow(stripe, team, subscriptionId, depth + 1);
      await store.completeAction(team, action);
      return;
    }
    let session: StripeCheckoutSession | null | undefined;
    const sessionId = action.sessionId ?? attempt.sessionId;
    if (sessionId) session = await stripe.getSession(sessionId);
    else session = await recoverSession(stripe, team, attempt.id, attempt.reservedAt);
    if (session === undefined)
      throw new RetryLater(`attempt ${attempt.id} is still being reserved; its session cannot be expired yet`);
    if (session === null) {
      // No session exists for a stale reservation: the request that made it never created one.
      if (attempt.state === "reserving" && !sessionId)
        await store.transitionAttempt(team, attempt.id, "reserving", "abandoned", {}, now());
      await store.completeAction(team, action);
      return;
    }
    if (session.status === "open") {
      try {
        await stripe.expireSession(session.id);
      } catch (e) {
        // Stripe refuses to expire a session that is no longer open; the retrieve below says what it became.
        logger.info("billing: expire refused", { team, session: session.id, detail: (e as Error).message });
      }
      session = await stripe.getSession(session.id);
      if (!session) throw new RetryLater(`session ${sessionId} vanished while expiring it`);
    }
    if (session.status === "expired") {
      await store.transitionAttempt(team, attempt.id, attempt.state, "expired", { sessionId: session.id }, now());
    } else if (session.status === "complete") {
      // Paid before the expiry landed: the attempt is processing, and its subscription's sync decides (a duplicate).
      await store.transitionAttempt(
        team,
        attempt.id,
        attempt.state,
        "processing",
        { sessionId: session.id, ...(session.subscription ? { subscriptionId: session.subscription } : {}) },
        now(),
      );
      if (session.subscription) await syncFlow(stripe, team, session.subscription, depth + 1);
    } else {
      throw new RetryLater(`session ${session.id} is still open after expiring it`);
    }
    // A lost transition condition means another writer moved the attempt; the action is done either way.
    await store.completeAction(team, action);
  };

  /** The subscription an attempt past its session paid for: recorded on the attempt, or read from its session. */
  const subscriptionOf = async (stripe: StripeClient, attempt: Attempt): Promise<string | null> => {
    let id = attempt.subscriptionId;
    if (id === null && attempt.sessionId !== null)
      id = (await stripe.getSession(attempt.sessionId))?.subscription ?? null;
    return id;
  };

  const runFollowUps = async (stripe: StripeClient, team: string, followUps: FollowUp[], depth: number) => {
    const failures: string[] = [];
    for (const f of followUps) {
      try {
        if (f.kind === "cancel_subscription") await cancelOwner(stripe, team, f);
        // A sync nested in an expiry (depth > 0) leaves the queued expiries to the run that nested it, which completes
        // its action only once the nested sync and its cleanup have succeeded: completing it here would let a failure
        // later in the nested run drop the reconciliation the action exists for.
        else if (f.kind === "expire_session") {
          if (depth === 0) await expireSuperseded(stripe, team, f, depth);
        } else await resumeCleanup(cleanupDeps(stripe), f.subscriptionId);
      } catch (e) {
        failures.push(`${f.kind}: ${(e as Error).message}`);
      }
    }
    if (failures.length) throw new RetryLater(`follow-up actions failed: ${failures.join("; ")}`);
  };

  // --- Subscription sync -----------------------------

  async function syncFlow(stripe: StripeClient, team: string, subscriptionId: string, depth = 0): Promise<string> {
    // Step 1: an open cleanup for S is resumed before anything else, whatever S's status.
    const cleanup = await store.getCleanup(subscriptionId);
    if (cleanup?.state === "open") await resumeCleanup(cleanupDeps(stripe), subscriptionId);
    // Steps 2 to 6.
    const r = await syncSubscription(
      store,
      team,
      () => fetchSnapshot(stripe, team, subscriptionId),
      now,
      (ownerId) => fetchStatus(stripe, ownerId),
    );
    if (r.outcome === "no_team") return "no_team";
    for (const l of r.decision.log) {
      const fields = { team, subscription: subscriptionId, case: r.decision.case, detail: l.message };
      if (l.level === "error") logger.error("billing sync", fields);
      else warn(logger, "billing sync", fields);
    }
    logger.info("billing sync committed", {
      team,
      subscription: subscriptionId,
      case: r.decision.case,
      attempt: r.decision.attempt ? `${r.decision.attempt.from}->${r.decision.attempt.to}` : null,
      plan: r.decision.team?.plan ?? null,
    });
    // Step 7.
    await runFollowUps(stripe, team, r.decision.followUps, depth);
    return `synced:${r.decision.case}`;
  }

  return {
    syncFlow: (stripe: StripeClient, team: string, subscriptionId: string) => syncFlow(stripe, team, subscriptionId),
    /**
     * Runs the team's queued pendingActions now, as the next sync would (team and account deletion: a
     * tombstone is never synced again). Each action is idempotent and leaves the queue only once done; any failure
     * throws RetryLater after trying the rest, and keeps that action queued for a retry. Returns how many ran.
     */
    runPendingActions: async (stripe: StripeClient, team: string): Promise<number> => {
      const pending = (await store.get(team)).pendingActions;
      if (pending.length) await runFollowUps(stripe, team, pending, 0);
      return pending.length;
    },
  };
}

export type BillingSync = ReturnType<typeof createBillingSync>;

export function createStripeWebhook(deps: StripeWebhookDeps) {
  const { store, logger } = deps;
  const now = deps.now ?? Date.now;
  const { syncFlow } = createBillingSync({ store, logger, now });

  const cleanupDeps = (stripe: StripeClient): CleanupDeps => ({ store, stripe, logger, now });

  /** Logs and swallows what is final (unknown objects, foreign metadata); everything else propagates. */
  const ignore = (event: StripeEvent, why: string, fields: Record<string, unknown> = {}) => {
    logger.info("stripe webhook ignored", { event: event.id, type: event.type, why, ...fields });
    return "ignored";
  };

  // --- Event handlers -------------------------------------------------------------------------------------

  const onSyncEvent = async (stripe: StripeClient, event: StripeEvent): Promise<string> => {
    const key = syncKey(event.type, event.data.object);
    if (!key.subscription) return ignore(event, "names no subscription");
    let team = key.team;
    if (!team) {
      // An invoice from an API version that does not copy the subscription's metadata: read it from the subscription.
      const sub = await stripe.getSubscription(key.subscription);
      if (!sub) return ignore(event, "unknown subscription", { subscription: key.subscription });
      team = str(sub.metadata?.team);
    }
    if (!team) return ignore(event, "no Dalmatian team in metadata", { subscription: key.subscription });
    try {
      const outcome = await syncFlow(stripe, team, key.subscription);
      return outcome === "no_team" ? ignore(event, "unknown team", { team }) : outcome;
    } catch (e) {
      if (e instanceof UnknownObjectError) return ignore(event, "unknown subscription", { subscription: e.id });
      if (e instanceof TeamMismatchError) {
        logger.error("billing: event and subscription name different teams", {
          event: event.id,
          subscription: e.subscriptionId,
          team: e.expected,
          found: e.found,
        });
        return "ignored";
      }
      throw e;
    }
  };

  const onSessionExpired = async (event: StripeEvent): Promise<string> => {
    const obj = event.data.object;
    const team = meta(obj, "team");
    const attemptId = meta(obj, "attempt_id");
    if (!team || !attemptId || !ATTEMPT_ID.test(attemptId)) return ignore(event, "no Dalmatian attempt in metadata");
    for (let i = 0; i < 3; i++) {
      const a = await store.getAttempt(team, attemptId);
      if (!a) return ignore(event, "unknown attempt", { team, attempt: attemptId });
      if (a.state !== "reserving" && a.state !== "pending") return `attempt already ${a.state}`;
      if (a.sessionId !== null && a.sessionId !== str(obj.id))
        return ignore(event, "another session of the attempt", { team, attempt: a.id });
      const r = await store.transitionAttempt(
        team,
        a.id,
        a.state,
        "expired",
        str(obj.id) ? { sessionId: str(obj.id)! } : {},
        now(),
      );
      if (r.ok) return "expired";
    }
    throw new RetryLater(`attempt ${attemptId} kept moving while expiring it`);
  };

  const onRefundEvent = async (stripe: StripeClient, event: StripeEvent): Promise<string> => {
    const subscriptionId = meta(event.data.object, "cleanup");
    if (!subscriptionId) return ignore(event, "not a cleanup refund");
    const outcome = await onCleanupRefundEvent(cleanupDeps(stripe), subscriptionId);
    return outcome === "missing"
      ? ignore(event, "unknown cleanup", { subscription: subscriptionId })
      : `cleanup:${outcome}`;
  };

  return async function handle(rawBody: Buffer, signature: string | undefined): Promise<WebhookResult> {
    let secret: string;
    try {
      secret = await deps.secret();
    } catch (e) {
      logger.error("stripe webhook: signing secret unavailable", { detail: (e as Error).message });
      return { status: 500, outcome: "no_secret" };
    }
    const verified = verifyStripeSignature(rawBody, signature, secret, Math.floor(now() / 1000));
    if (!verified.ok) {
      logger.info("stripe webhook refused", { why: verified.reason });
      return { status: 400, outcome: `unverified:${verified.reason}` };
    }
    const event = parseEvent(rawBody);
    if (!event) {
      logger.info("stripe webhook refused", { why: "malformed event" });
      return { status: 400, outcome: "malformed" };
    }
    if (deps.mode && event.livemode !== (deps.mode === "live")) {
      logger.error("stripe webhook: event from the other Stripe mode; stripe will retry", {
        event: event.id,
        type: event.type,
        livemode: typeof event.livemode === "boolean" ? event.livemode : null,
        mode: deps.mode,
      });
      return { status: 500, outcome: "wrong_mode" };
    }
    try {
      let outcome: string;
      if (event.type === SESSION_EXPIRED) outcome = await onSessionExpired(event);
      else if (SYNC_EVENTS.has(event.type)) outcome = await onSyncEvent(await deps.stripe(), event);
      else if (REFUND_EVENTS.has(event.type)) outcome = await onRefundEvent(await deps.stripe(), event);
      else outcome = ignore(event, "not a subscribed event");
      logger.info("stripe webhook handled", { event: event.id, type: event.type, outcome });
      return { status: 200, outcome };
    } catch (e) {
      const detail = (e as Error)?.message ?? String(e);
      const kind =
        e instanceof SyncContendedError
          ? "contended"
          : e instanceof UnknownPriceError
            ? "unknown_price"
            : e instanceof RetryLater
              ? "retry_later"
              : "error";
      logger.error("stripe webhook failed; stripe will retry", { event: event.id, type: event.type, kind, detail });
      return { status: 500, outcome: kind };
    }
  };
}

export type StripeWebhook = ReturnType<typeof createStripeWebhook>;
