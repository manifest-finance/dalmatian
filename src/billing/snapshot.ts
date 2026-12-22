// What a sync fetches from Stripe: the subscription's current state and the
// Checkout Session that created it, reduced to the SubscriptionSnapshot the ownership rule decides on.
import { isLive, type SubscriptionSnapshot, type SubscriptionStatus } from "../domain/billing.js";
import type { StripeClient, StripeInvoice } from "./stripe.js";

const STATUSES: ReadonlySet<string> = new Set<SubscriptionStatus>([
  "incomplete",
  "incomplete_expired",
  "trialing",
  "active",
  "past_due",
  "canceled",
  "unpaid",
  "paused",
]);

/** Stripe has no object with this id. The webhook acknowledges the event and changes nothing. */
export class UnknownObjectError extends Error {
  constructor(
    readonly kind: string,
    readonly id: string,
  ) {
    super(`stripe has no ${kind} ${id}`);
  }
}

/** The subscription's metadata names another team than the event did. Nothing is decided. */
export class TeamMismatchError extends Error {
  constructor(
    readonly subscriptionId: string,
    readonly expected: string,
    readonly found: string | null,
  ) {
    super(`subscription ${subscriptionId} belongs to ${JSON.stringify(found)}, not ${expected}`);
  }
}

/** The PaymentIntent that paid an invoice, from its payments list (the pinned API version has no invoice.payment_intent). */
export function paymentIntentOf(invoice: StripeInvoice): string | null {
  const paid = invoice.payments?.data.find((p) => p.status === "paid" && p.payment.type === "payment_intent");
  return paid?.payment.payment_intent ?? null;
}

/** S's first invoice, and the PaymentIntent and amount that paid it once they are readable. */
export type FirstInvoice = NonNullable<SubscriptionSnapshot["firstInvoice"]>;

/**
 * S's first invoice, from the candidate invoices in order: the first one created with S (billing_reason
 * subscription_create). A renewal, which a subscription's latest_invoice becomes after its first period, is never
 * taken for it. Its PaymentIntent and amount are null while it is not paid by a readable PaymentIntent; the invoice
 * is still returned, so its id can be recorded before latest_invoice moves on and it can no longer be found. null
 * when no candidate is S's first invoice.
 */
export async function identifyFirstInvoice(
  stripe: StripeClient,
  candidates: (string | null | undefined)[],
): Promise<FirstInvoice | null> {
  const ids = [...new Set(candidates.filter((id): id is string => typeof id === "string" && id.length > 0))];
  let found: FirstInvoice | null = null;
  for (const id of ids) {
    if (found === null) {
      const invoice = await stripe.getInvoice(id);
      if (invoice && invoice.billing_reason === "subscription_create") {
        const paymentIntentId = paymentIntentOf(invoice);
        const paid = paymentIntentId !== null && invoice.amount_paid > 0;
        found = {
          id: invoice.id,
          paymentIntentId: paid ? paymentIntentId : null,
          amount: paid ? invoice.amount_paid : null,
        };
      }
    }
  }
  return found;
}

/** The status of a subscription in Stripe now; null when Stripe no longer has it. Used for the recorded owner. */
export async function fetchStatus(stripe: StripeClient, subscriptionId: string): Promise<SubscriptionStatus | null> {
  const sub = await stripe.getSubscription(subscriptionId);
  if (!sub) return null;
  if (!STATUSES.has(sub.status)) throw new Error(`subscription ${sub.id} has unknown status ${sub.status}`);
  return sub.status as SubscriptionStatus;
}

/**
 * Fetches S and its session. The first invoice is only identified when S is live and its session paid, the only case
 * (a takeover or a duplicate) in which the decision can use it.
 */
export async function fetchSnapshot(
  stripe: StripeClient,
  team: string,
  subscriptionId: string,
): Promise<SubscriptionSnapshot> {
  const sub = await stripe.getSubscription(subscriptionId);
  if (!sub) throw new UnknownObjectError("subscription", subscriptionId);
  const owner = sub.metadata?.team ?? null;
  if (owner !== team) throw new TeamMismatchError(subscriptionId, team, owner);
  if (!STATUSES.has(sub.status)) throw new Error(`subscription ${sub.id} has unknown status ${sub.status}`);
  const status = sub.status as SubscriptionStatus;
  const session = await stripe.sessionForSubscription(sub.id);
  const item = sub.items?.data?.[0];

  const firstInvoice =
    isLive(status) && session?.payment_status === "paid"
      ? await identifyFirstInvoice(stripe, [session.invoice, sub.latest_invoice])
      : null;

  const currentPeriodEnd = typeof item?.current_period_end === "number" ? item.current_period_end * 1000 : null;
  return {
    id: sub.id,
    status,
    lookupKey: item?.price?.lookup_key ?? null,
    pricePlan: item?.price?.metadata?.lookout_plan ?? null,
    attemptId: sub.metadata?.attempt_id ?? null,
    paymentStatus: session?.payment_status ?? null,
    currentPeriodEnd,
    cancelsAt: cancelsAt(sub.cancel_at, sub.cancel_at_period_end, currentPeriodEnd),
    billingEmail: session?.customer_details?.email ?? null,
    firstInvoice,
  };
}

/**
 * When a scheduled cancellation ends the subscription, epoch ms; null when none is scheduled. cancel_at decides when
 * Stripe sets it (it also does for a cancel at period end); otherwise cancel_at_period_end means the period end.
 */
export function cancelsAt(
  cancelAt: number | null | undefined,
  atPeriodEnd: boolean | null | undefined,
  currentPeriodEnd: number | null,
): number | null {
  if (typeof cancelAt === "number") return cancelAt * 1000;
  return atPeriodEnd === true ? currentPeriodEnd : null;
}
