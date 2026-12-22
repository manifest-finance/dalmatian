// The subscription sync. Stripe neither orders
// events nor delivers each once, so a sync never applies an event's contents: it reads the billing version, fetches
// the subscription's current state, decides under the ownership rule and commits on that version. A sync that loses
// any condition reads, fetches and decides again, so a fetch made before another commit can never commit over it.
//
// Resuming an open cleanup (step 1) and the follow-up actions (step 7) call Stripe, so the webhook does them around
// this function; `fetch` is the only Stripe call made here.
import {
  ATTEMPT_ID,
  decideSync,
  isLive,
  type SubscriptionSnapshot,
  type SubscriptionStatus,
  type SyncDecision,
} from "../domain/billing.js";
import type { BillingStore } from "../store/types.js";

/** The first try and three more (step 6), then the webhook answers 500 so Stripe retries. */
export const SYNC_ATTEMPTS = 4;

export type SyncResult = { outcome: "committed"; decision: SyncDecision } | { outcome: "no_team" };

/** Every try lost a condition to a concurrent write. Nothing was written by this sync. */
export class SyncContendedError extends Error {
  constructor(readonly team: string) {
    super(`billing sync for team ${team} lost its condition ${SYNC_ATTEMPTS} times`);
  }
}

/**
 * `fetchOwnerStatus` reads the recorded owner's status from Stripe. It is called only when the decision turns on
 * whether that owner is live (a live, paid S that is not the owner and has no cleanup row), after the version read
 * like `fetch`, whatever status the owner is recorded with: its own events may not have arrived yet. An owner that
 * has already ended must not make S a duplicate (canceled and refunded), and an owner recorded unpaid or paused that
 * has since recovered must not be taken over and queued for cancellation.
 */
export async function syncSubscription(
  store: BillingStore,
  team: string,
  fetch: () => Promise<SubscriptionSnapshot>,
  now: () => number = Date.now,
  fetchOwnerStatus?: (subscriptionId: string) => Promise<SubscriptionStatus | null>,
): Promise<SyncResult> {
  for (let i = 0; i < SYNC_ATTEMPTS; i++) {
    // The version and the team's plan are read before the fetch: the fetch is then newer than every commit the
    // version reflects.
    const state = await store.syncState(team);
    if (!state.team) return { outcome: "no_team" };
    const sub = await fetch();
    const attempt =
      sub.attemptId !== null && ATTEMPT_ID.test(sub.attemptId) ? await store.getAttempt(team, sub.attemptId) : null;
    const currentId = state.billing.currentAttemptId;
    const current =
      currentId === null ? null : currentId === attempt?.id ? attempt : await store.getAttempt(team, currentId);
    const cleanupExists = (await store.getCleanup(sub.id)) !== null;
    const ownerId = state.billing.ownerSubscriptionId;
    const ownerMatters =
      ownerId !== null && ownerId !== sub.id && isLive(sub.status) && sub.paymentStatus === "paid" && !cleanupExists;
    const ownerStatus = fetchOwnerStatus && ownerMatters ? await fetchOwnerStatus(ownerId) : undefined;
    const at = now();
    const decision = decideSync({
      billing: state.billing,
      team: state.team,
      sub,
      attempt,
      current,
      cleanupExists,
      ...(ownerStatus !== undefined ? { ownerStatus } : {}),
      now: at,
    });
    const r = await store.commitSync(team, { expectedVersion: state.billing.version, decision, now: at });
    if (r === "committed") return { outcome: "committed", decision };
  }
  throw new SyncContendedError(team);
}
