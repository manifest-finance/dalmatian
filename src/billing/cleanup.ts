// Duplicate cleanup. A sync that finds a second live, paid subscription records a cleanup
// row in the same transaction that marks its attempt `duplicate`; this module carries the row out. Each step is
// idempotent and re-reads Stripe, so the sync that detected the duplicate, every later sync of it, a refund event and
// the hourly sweeper can all resume the same row without double-cancelling or double-refunding:
//
// - cancel: retrieve S; cancel it unless it is canceled; record `canceled`.
// - resolve: when the sync could not resolve S's first payment, find it now (the invoice created with S, paid by a
//   PaymentIntent) and record it; a renewal is never taken for it.
// - refund: list the PaymentIntent's refunds and count only those with metadata.cleanup=<S>. A succeeded total equal
//   to `amount` is done; a pending or requires_action refund is waited for; otherwise refund what is left, under
//   `dup-refund-<S>-<n>` where n is the number of this cleanup's failed or canceled refunds, so concurrent resumes
//   send the same key and a failed refund makes the next try a new refund.
// - done: only when S is canceled and the succeeded refunds total `amount`.
// - needs_operator: instead of a new refund once MAX_FAILED_REFUNDS of this cleanup's refunds have failed or been
//   canceled. A refund that fails every time (a closed or blocked card, or a refund that succeeds and
//   then fails asynchronously) would otherwise be replaced forever: each failure reopens a done row and the next
//   resume refunds again. The state is terminal; the webhook and the sweeper never resume it, and entering it logs
//   NEEDS_OPERATOR_MESSAGE at error level, which the alarms in infra/billing.tf page on (docs/self-hosting.md, "Duplicate
//   cleanup", is the runbook).
//
// Every write is updateCleanup on the state and version read. A writer that loses reads the row and Stripe again.
import type { CleanupPatch, CleanupRow } from "../domain/billing.js";
import type { Logger } from "../log.js";
import type { BillingStore } from "../store/types.js";
import { identifyFirstInvoice } from "./snapshot.js";
import type { StripeClient, StripeRefund } from "./stripe.js";

/** Reads of the row per resume: cancel, resolve, refund, re-check, and room for a lost condition or two. */
const CLEANUP_STEPS = 7;

/**
 * This cleanup's failed or canceled refunds at which it stops refunding and needs an operator: the first refund and
 * at most MAX_FAILED_REFUNDS - 1 replacements are ever made.
 */
export const MAX_FAILED_REFUNDS = 3;
/** The log line infra/billing.tf's needs-operator metric filters count. Changing it changes the alarm. */
export const NEEDS_OPERATOR_MESSAGE = "billing cleanup needs an operator: refunds keep failing";

export interface CleanupDeps {
  store: BillingStore;
  stripe: StripeClient;
  logger: Logger;
  now: () => number;
}

export type CleanupOutcome = "missing" | "done" | "waiting" | "needs_operator";

/** A cleanup step failed in Stripe or cannot proceed; the row records it and stays open for a retry or an operator. */
export class CleanupError extends Error {}

interface RefundTally {
  ids: string[];
  succeeded: number;
  inFlight: boolean;
  /** This cleanup's failed or canceled refunds: n in the idempotency key of the next refund. */
  failedCount: number;
}

export function tallyRefunds(refunds: StripeRefund[], subscriptionId: string): RefundTally {
  const mine = refunds.filter((r) => r.metadata?.cleanup === subscriptionId);
  return {
    ids: mine.map((r) => r.id),
    succeeded: mine.filter((r) => r.status === "succeeded").reduce((n, r) => n + r.amount, 0),
    inFlight: mine.some((r) => r.status === "pending" || r.status === "requires_action"),
    failedCount: mine.filter((r) => r.status === "failed" || r.status === "canceled").length,
  };
}

const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The next write for an open row, after making the Stripe call it needs; null when there is nothing to do until a
 * refund in flight settles.
 */
async function nextStep(deps: CleanupDeps, row: CleanupRow): Promise<CleanupPatch | null> {
  const { stripe, logger } = deps;
  const s = row.subscriptionId;
  if (!row.canceled) {
    const sub = await stripe.getSubscription(s);
    if (!sub)
      logger.error("billing cleanup: stripe has no such subscription; recording it as canceled", { subscription: s });
    else if (sub.status !== "canceled") await stripe.cancelSubscription(s);
    return { canceled: true };
  }
  if (row.paymentIntentId === null || row.amount === null) {
    // The first payment could not be resolved when the duplicate was recorded (the invoice or its payment was not
    // readable yet). Resolve it now and record it before any refund. A recorded first invoice comes first: S's
    // latest_invoice may be a renewal by now. An invoice identified without its payment is recorded on its own, so
    // later resumes still know it. Until the payment resolves the row stays open and every resume tries again.
    const candidates: (string | null | undefined)[] = [row.invoiceId];
    if (row.invoiceId === null) {
      const sub = await stripe.getSubscription(s);
      const session = await stripe.sessionForSubscription(s);
      candidates.push(session?.invoice, sub?.latest_invoice);
    }
    const first = await identifyFirstInvoice(stripe, candidates);
    if (first !== null && first.paymentIntentId !== null && first.amount !== null)
      return { invoiceId: first.id, paymentIntentId: first.paymentIntentId, amount: first.amount };
    if (first !== null && first.id !== row.invoiceId) return { invoiceId: first.id };
    throw new CleanupError(`the first payment of ${s} cannot be resolved yet; its refund waits for it`);
  }
  const tally = tallyRefunds(await stripe.listRefunds(row.paymentIntentId), s);
  if (tally.succeeded >= row.amount) return { refundIds: tally.ids, refunded: true, state: "done", lastError: null };
  if (tally.inFlight) return sameIds(tally.ids, row.refundIds) ? null : { refundIds: tally.ids };
  if (tally.failedCount >= MAX_FAILED_REFUNDS)
    return {
      refundIds: tally.ids,
      refunded: false,
      state: "needs_operator",
      lastError: `${tally.failedCount} refunds of this cleanup failed or were canceled; refunded ${tally.succeeded} of ${row.amount}`,
    };
  const refund = await stripe.createRefund(
    { paymentIntentId: row.paymentIntentId, amount: row.amount - tally.succeeded, metadata: { cleanup: s } },
    `dup-refund-${s}-${tally.failedCount}`,
  );
  logger.info("billing cleanup: refund created", { subscription: s, refund: refund.id, status: refund.status });
  return { refundIds: [...new Set([...tally.ids, refund.id])], refunded: false };
}

/** Carries an open cleanup row as far as it can go now. Throws (after recording the failure) when a step fails. */
export async function resumeCleanup(deps: CleanupDeps, subscriptionId: string): Promise<CleanupOutcome> {
  const { store, logger } = deps;
  for (let i = 0; i < CLEANUP_STEPS; i++) {
    const row = await store.getCleanup(subscriptionId);
    if (!row) return "missing";
    if (row.state === "done") return "done";
    if (row.state === "needs_operator") return "needs_operator";
    let patch: CleanupPatch | null;
    try {
      patch = await nextStep(deps, row);
    } catch (e) {
      const message = (e as Error).message;
      logger.error("billing cleanup step failed", { subscription: subscriptionId, detail: message });
      // Best effort: a lost condition here means another writer moved the row, which is recorded there instead.
      await store.updateCleanup(
        subscriptionId,
        { state: row.state, version: row.version },
        { failures: row.failures + 1, lastError: message.slice(0, 500) },
      );
      throw e;
    }
    if (patch === null) return "waiting";
    const r = await store.updateCleanup(subscriptionId, { state: row.state, version: row.version }, patch);
    if (r === "updated" && patch.state === "done") {
      logger.info("billing cleanup done", { subscription: subscriptionId });
      return "done";
    }
    if (r === "updated" && patch.state === "needs_operator") {
      logger.error(NEEDS_OPERATOR_MESSAGE, {
        subscription: subscriptionId,
        team: row.team,
        payment_intent: row.paymentIntentId,
        amount: row.amount,
        canceled: row.canceled,
        refund_ids: patch.refundIds,
        cap: MAX_FAILED_REFUNDS,
        detail: patch.lastError,
      });
      return "needs_operator";
    }
  }
  throw new CleanupError(`billing cleanup for ${subscriptionId} did not settle in ${CLEANUP_STEPS} steps`);
}

/**
 * A refund event for this cleanup (refund.updated or refund.failed). The event only says where to look: the refunds
 * are re-read from Stripe, and a `done` row whose succeeded refunds no longer total `amount` (a refund failed after it
 * succeeded) is reopened. An open row, reopened or not, is then resumed, which moves it to needs_operator rather than
 * refunding again once its refunds have reached the cap. A needs_operator row is left as it is.
 */
export async function onCleanupRefundEvent(deps: CleanupDeps, subscriptionId: string): Promise<CleanupOutcome> {
  const { store, stripe, logger, now } = deps;
  for (let i = 0; i < CLEANUP_STEPS; i++) {
    const row = await store.getCleanup(subscriptionId);
    if (!row) return "missing";
    if (row.state === "open") return resumeCleanup(deps, subscriptionId);
    if (row.state === "needs_operator") return "needs_operator";
    if (row.paymentIntentId === null || row.amount === null) return "done";
    const tally = tallyRefunds(await stripe.listRefunds(row.paymentIntentId), subscriptionId);
    if (tally.succeeded >= row.amount) return "done";
    const r = await store.updateCleanup(
      subscriptionId,
      { state: "done", version: row.version },
      { state: "open", refunded: false, refundIds: tally.ids, reopenedAt: now() },
    );
    if (r === "updated")
      logger.error("billing cleanup reopened: a refund failed after the cleanup was done", {
        subscription: subscriptionId,
        succeeded: tally.succeeded,
        amount: row.amount,
      });
  }
  throw new CleanupError(`billing cleanup for ${subscriptionId} could not be reopened`);
}
