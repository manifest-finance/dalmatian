// Ending a team's subscriptions when its owner closes their account (DELETE /v1/me). Which ones still have to end is
// Stripe's answer at that moment, never our recorded status: an unpaid or paused subscription is not live here, but
// Stripe keeps it, and paying its invoice or resuming it starts it billing again. `canceled` and `incomplete_expired`
// are the only two statuses Stripe never moves a subscription out of.
import { hasEnded, isLive, type BillingRecord } from "../domain/billing.js";
import type { BillingStore } from "../store/types.js";
import { UnknownObjectError } from "./snapshot.js";
import type { StripeClient } from "./stripe.js";
import type { BillingSync } from "./webhook.js";

/** What Stripe holds for a team that is about to be deleted. */
export interface TeamSubscriptions {
  team: string;
  /** Every subscription Stripe does not report as ended. */
  unended: string[];
  /** The recorded owner ended in Stripe, but its end is not recorded yet. */
  ownerToSync: boolean;
}

/**
 * Reads the team's subscriptions from Stripe: all of its Customer's, and the recorded owner. One that names another
 * team in its metadata is that team's and is left out. Throws when Stripe cannot answer or does not have the recorded
 * owner, since then nothing says what still bills. Writes nothing.
 */
export async function readTeamSubscriptions(stripe: StripeClient, billing: BillingRecord): Promise<TeamSubscriptions> {
  const { team, customerId, ownerSubscriptionId: ownerId } = billing;
  const listed = customerId === null ? [] : await stripe.listSubscriptions(customerId);
  const subs = listed.filter((s) => s.id === ownerId || !s.metadata?.team || s.metadata.team === team);
  if (ownerId !== null && !subs.some((s) => s.id === ownerId)) {
    const owner = await stripe.getSubscription(ownerId);
    if (!owner) throw new UnknownObjectError("subscription", ownerId);
    subs.push(owner);
  }
  const owner = subs.find((s) => s.id === ownerId);
  return {
    team,
    unended: subs.filter((s) => !hasEnded(s.status)).map((s) => s.id),
    ownerToSync: owner !== undefined && hasEnded(owner.status) && isLive(billing.ownerStatus),
  };
}

/**
 * Cancels the team's unended subscriptions at once (no proration, no refund, no credit), then syncs the owner, so the
 * billing item no longer reads live. `beforeCancel` runs before each cancel and stops everything by throwing. Safe to
 * repeat: a subscription that has ended meanwhile is not canceled again. Returns how many were canceled.
 *
 * A subscription of the team that is not the recorded owner is synced before it is canceled, and before the owner
 * is: a second payment whose webhook has not arrived is then a duplicate of a live owner, and is refunded as any
 * duplicate is. Canceled first, its webhook would find a deleted team and nobody would refund it.
 */
export async function endTeamSubscriptions(
  deps: { stripe: StripeClient; store: BillingStore; sync: BillingSync },
  { team, unended, ownerToSync }: TeamSubscriptions,
  beforeCancel: () => Promise<void>,
): Promise<number> {
  const { stripe, store, sync } = deps;
  const recorded = (await store.get(team)).ownerSubscriptionId;
  let canceled = 0;
  for (const id of [...unended.filter((s) => s !== recorded), ...unended.filter((s) => s === recorded)]) {
    if (id !== recorded && (await stripe.getSubscription(id))?.metadata?.team === team) {
      await beforeCancel();
      await sync.syncFlow(stripe, team, id);
    }
    const sub = await stripe.getSubscription(id);
    if (sub && !hasEnded(sub.status)) {
      await beforeCancel();
      await stripe.cancelSubscription(id);
      canceled++;
    }
  }
  // Read again: the sync of a paid subscription may have made it the owner.
  const owner = (await store.get(team)).ownerSubscriptionId;
  if (owner !== null && (unended.length > 0 || ownerToSync)) await sync.syncFlow(stripe, team, owner);
  return canceled;
}
