// Billing state and the rules that change it: the checkout attempt lifecycle, its transition table, and
// the ownership rule a subscription sync applies. Pure: the stores (src/store/) commit what these functions decide,
// and only src/billing/ talks to Stripe.
import { randomBytes } from "node:crypto";
import { paidPlan, planForLookupKey, type PaidPlan } from "./plans.js";

export type AttemptState =
  "reserving" | "pending" | "processing" | "complete" | "failed" | "expired" | "abandoned" | "duplicate";

export const TERMINAL_STATES: ReadonlySet<AttemptState> = new Set([
  "complete",
  "failed",
  "expired",
  "abandoned",
  "duplicate",
]);
export const isTerminal = (s: AttemptState): boolean => TERMINAL_STATES.has(s);

/** Stripe subscription statuses. */
export type SubscriptionStatus =
  "incomplete" | "incomplete_expired" | "trialing" | "active" | "past_due" | "canceled" | "unpaid" | "paused";

/** "Live": the statuses under which a subscription holds, or may take, the team's entitlements. */
export const LIVE_STATUSES: ReadonlySet<SubscriptionStatus> = new Set(["active", "trialing", "past_due"]);
export const isLive = (s: SubscriptionStatus | null): boolean => s !== null && LIVE_STATUSES.has(s);

/** "Ended": the two statuses Stripe never moves a subscription out of. Unpaid and paused ones can bill again. */
export const hasEnded = (status: string | null): boolean => status === "canceled" || status === "incomplete_expired";

/** An attempt row lives this long after it reaches a terminal state (DynamoDB TTL). */
export const ATTEMPT_TTL_SECONDS = 90 * 24 * 3600;

export const ATTEMPT_ID = /^upg_[A-Za-z0-9]{16,64}$/;
export const newAttemptId = (): string => `upg_${randomBytes(12).toString("hex")}`;

/** The billing item, `pk=BILLING#<slug> sk=STRIPE`. A team with no item reads as `emptyBilling` at version 0. */
export interface BillingRecord {
  team: string;
  /** Set once, never changed. */
  customerId: string | null;
  /** The one subscription that owns the team's entitlements; kept after it stops being live. */
  ownerSubscriptionId: string | null;
  ownerStatus: SubscriptionStatus | null;
  /** The catalogue plan the owner's price stands for. */
  plan: string | null;
  /** The team's plan and limit before the owner took over; a team whose owner is no longer live returns to them. */
  basePlan: string | null;
  baseLimit: number | null;
  /** Epoch ms. */
  currentPeriodEnd: number | null;
  /**
   * Epoch ms: when a cancellation scheduled in Stripe (cancel_at, or cancel_at_period_end) ends the owner; null when
   * none is scheduled, so a resumed subscription clears it. The owner stays live until then.
   */
  cancelsAt: number | null;
  billingEmail: string | null;
  currentAttemptId: string | null;
  /**
   * Stripe actions a takeover committed to, kept until the webhook reports each one done (completeAction): so a
   * crash after the commit, or a failed call, is retried by the next sync of any subscription of the team.
   */
  pendingActions: PendingAction[];
  /** Every write sets version + 1 on condition that the version is still the one the writer read. */
  version: number;
}

export const emptyBilling = (team: string): BillingRecord => ({
  team,
  customerId: null,
  ownerSubscriptionId: null,
  ownerStatus: null,
  plan: null,
  basePlan: null,
  baseLimit: null,
  currentPeriodEnd: null,
  cancelsAt: null,
  billingEmail: null,
  currentAttemptId: null,
  pendingActions: [],
  version: 0,
});

/** One checkout attempt, `pk=BILLING#<slug> sk=ATTEMPT#<id>`. */
export interface Attempt {
  id: string;
  team: string;
  state: AttemptState;
  plan: string;
  /** The Checkout Session parameters, frozen at reservation so every create call sends exactly these. */
  request: Record<string, string>;
  sessionId: string | null;
  url: string | null;
  /** The session's expires_at, epoch ms. */
  expiresAt: number | null;
  subscriptionId: string | null;
  /** Epoch ms. */
  reservedAt: number;
  createdBy: string;
  /** Epoch ms. */
  updatedAt: number;
  /** Epoch seconds; set when the attempt reaches a terminal state. */
  ttl: number | null;
}

/** What a reservation stores; the store sets the rest. */
export type NewAttempt = Pick<Attempt, "id" | "team" | "plan" | "request" | "reservedAt" | "createdBy">;

/** Fields a transition may set alongside the state. */
export type AttemptFields = Partial<Pick<Attempt, "sessionId" | "url" | "expiresAt" | "subscriptionId">>;

/** A duplicate subscription's cleanup, `pk=BILLING_CLEANUP sk=<subscription id>`. */
export interface CleanupRow {
  subscriptionId: string;
  team: string;
  attemptId: string | null;
  invoiceId: string | null;
  paymentIntentId: string | null;
  /** The first payment, in the currency's minor unit. */
  amount: number | null;
  canceled: boolean;
  refundIds: string[];
  refunded: boolean;
  /**
   * `needs_operator` is terminal: MAX_FAILED_REFUNDS of this cleanup's refunds failed or were canceled
   * (src/billing/cleanup.ts), and neither the webhook nor the sweeper resumes it again.
   */
  state: "open" | "done" | "needs_operator";
  failures: number;
  lastError: string | null;
  /** Epoch ms. */
  createdAt: number;
  reopenedAt: number | null;
  /** Every write sets version + 1 on condition that the state and version are still the ones the writer read. */
  version: number;
}

export type CleanupState = CleanupRow["state"];
export type CleanupPatch = Partial<
  Pick<
    CleanupRow,
    | "invoiceId"
    | "paymentIntentId"
    | "amount"
    | "canceled"
    | "refundIds"
    | "refunded"
    | "state"
    | "failures"
    | "lastError"
    | "reopenedAt"
  >
>;

// --- Attempt transitions -------------------------------------------------------------------------------------
// Every transition is a conditional write on `state = <from>`. The table is split by who may make the
// transition: the upgrade routes, recovery and `checkout.session.expired` (transitionAttempt), or a subscription
// sync (commitSync). Anything in neither list is refused.

type Edge = readonly [from: AttemptState, to: AttemptState];

export const ROUTE_TRANSITIONS: readonly Edge[] = [
  ["reserving", "pending"],
  ["reserving", "processing"],
  ["reserving", "expired"],
  ["pending", "expired"],
  ["reserving", "abandoned"],
  ["pending", "processing"],
];

export const SYNC_TRANSITIONS: readonly Edge[] = [
  ["reserving", "processing"],
  ["pending", "processing"],
  ["reserving", "complete"],
  ["pending", "complete"],
  ["processing", "complete"],
  ["reserving", "failed"],
  ["pending", "failed"],
  ["processing", "failed"],
  ["reserving", "duplicate"],
  ["pending", "duplicate"],
  ["processing", "duplicate"],
];

const allowed = (edges: readonly Edge[], from: AttemptState, to: AttemptState) =>
  edges.some(([f, t]) => f === from && t === to);
export const routeMayTransition = (from: AttemptState, to: AttemptState): boolean =>
  allowed(ROUTE_TRANSITIONS, from, to);
export const syncMayTransition = (from: AttemptState, to: AttemptState): boolean => allowed(SYNC_TRANSITIONS, from, to);

/** A transition outside the table for its caller. Nothing was written. */
export class AttemptTransitionError extends Error {
  constructor(
    readonly from: AttemptState,
    readonly to: AttemptState,
  ) {
    super(`attempt transition ${from} -> ${to} is not allowed here`);
  }
}

// --- The ownership rule --------------------------------------------------------------------------------------

/** What a sync fetched from Stripe: the subscription S and the Checkout Session that created it. */
export interface SubscriptionSnapshot {
  id: string;
  status: SubscriptionStatus;
  /** The lookup_key of S's price; null once a newer price of the plan has taken the key over. */
  lookupKey: string | null;
  /**
   * The plan id in S's price's metadata (lookout_plan, set on every price infra/account/stripe.tf creates). It decides
   * the plan only when lookupKey is null: a replaced price keeps billing its subscriptions but loses its lookup_key.
   */
  pricePlan: string | null;
  /** S's metadata.attempt_id, which Dalmatian set at checkout. */
  attemptId: string | null;
  /** payment_status of the session that created S; null when no session created it. */
  paymentStatus: "paid" | "unpaid" | "no_payment_required" | null;
  /** Epoch ms. */
  currentPeriodEnd: number | null;
  /** Epoch ms: when S's scheduled cancellation ends it; null when none is scheduled. */
  cancelsAt: number | null;
  billingEmail: string | null;
  /**
   * S's first invoice (billing_reason subscription_create), for a duplicate's refund; null when none was identified.
   * The PaymentIntent and amount are null while its payment is not readable; the cleanup then resolves them from the
   * recorded invoice before refunding.
   */
  firstInvoice: { id: string; paymentIntentId: string | null; amount: number | null } | null;
}

export type OwnershipCase = "1" | "2a" | "2b" | "2c" | "2d" | "2e";

export type PendingAction =
  /**
   * Expire a superseded attempt's session, under the route's expiry rules. `sessionId` is null when the attempt
   * was still reserving at the takeover; the executor then reads the attempt (or recovers it) for its session.
   */
  | { kind: "expire_session"; attemptId: string; sessionId: string | null }
  /** Cancel a previous owner that is unpaid or paused, with no refund. */
  | { kind: "cancel_subscription"; subscriptionId: string };

export type FollowUp =
  | PendingAction
  /** Resume the duplicate cleanup for this subscription; its own row keeps it until it is done. */
  | { kind: "cleanup"; subscriptionId: string };

export const sameAction = (a: PendingAction, b: PendingAction): boolean =>
  a.kind === b.kind &&
  (a.kind === "cancel_subscription"
    ? a.subscriptionId === (b as typeof a).subscriptionId
    : a.attemptId === (b as typeof a).attemptId && a.sessionId === (b as typeof a).sessionId);

export interface SyncInput {
  billing: BillingRecord;
  /** The team's current plan and limit. */
  team: { plan: string; limit: number | null };
  sub: SubscriptionSnapshot;
  /** A_S: the attempt named by S's metadata.attempt_id, if its row exists. */
  attempt: Attempt | null;
  /** C: the team's current attempt, if any. */
  current: Attempt | null;
  /** Whether a cleanup row exists for S: S was recorded as a duplicate, and can never take ownership. */
  cleanupExists: boolean;
  /**
   * O's status as fetched from Stripe in this sync (null: Stripe no longer has it). Absent when it was not fetched;
   * the recorded billing.ownerStatus is used then.
   */
  ownerStatus?: SubscriptionStatus | null;
  now: number;
}

export interface SyncDecision {
  case: OwnershipCase;
  /** The billing item to write; its version is the read version + 1. */
  billing: BillingRecord;
  /** The team's new plan and limit; null when they do not change. */
  team: { plan: string; limit: number | null } | null;
  attempt: { id: string; from: AttemptState; to: AttemptState; fields: AttemptFields } | null;
  cleanup: CleanupRow | null;
  /**
   * Attempts other than A_S whose state the decision depends on: the commit requires each to be still in the
   * state read. A takeover fences the current attempt, so a link published after the read is not missed.
   */
  fences: { id: string; state: AttemptState }[];
  /** The persisted pending actions (billing.pendingActions after this commit), then a cleanup to resume. */
  followUps: FollowUp[];
  log: { level: "warn" | "error"; message: string }[];
}

/**
 * S's price names no plan that can be bought: its lookup_key is one no catalogue plan uses, or it has none and its
 * metadata names no paid plan. The plan it pays for is unknown. Nothing is decided.
 */
export class UnknownPriceError extends Error {
  constructor(
    readonly lookupKey: string | null,
    readonly pricePlan: string | null = null,
  ) {
    super(
      lookupKey === null
        ? `no catalogue plan for a price with no lookup_key and metadata plan ${JSON.stringify(pricePlan)}`
        : `no catalogue plan for price lookup_key ${JSON.stringify(lookupKey)}`,
    );
  }
}

/**
 * The plan S pays for. A price with a lookup_key is the plan's current price, and the key alone decides. A price
 * without one is a former price of a plan: replacing a price moves the key to the new one (infra/account/stripe.tf,
 * transfer_lookup_key), and Stripe goes on billing the subscriptions already on the old one, so the plan its
 * metadata names decides.
 */
const planFor = (sub: SubscriptionSnapshot) => {
  let p: PaidPlan | null = null;
  if (sub.lookupKey !== null) p = planForLookupKey(sub.lookupKey);
  else if (sub.pricePlan !== null) p = paidPlan(sub.pricePlan);
  if (!p) throw new UnknownPriceError(sub.lookupKey, sub.pricePlan);
  return p;
};

/**
 * The ownership rule: what one sync of S changes. Every combination of (S is or is
 * not the owner O) x (S's status, paid or not) x (O live or not) lands in exactly one case. The billing item is
 * always written, so every sync advances the version.
 */
export function decideSync(input: SyncInput): SyncDecision {
  const { billing, team, sub, attempt, current, now } = input;
  const next: BillingRecord = { ...billing, version: billing.version + 1 };
  const log: SyncDecision["log"] = [];
  let teamChange: SyncDecision["team"] = null;
  let cleanup: CleanupRow | null = null;
  const fences: SyncDecision["fences"] = [];
  const extra: FollowUp[] = [];
  const done = (c: OwnershipCase, attemptMove: SyncDecision["attempt"]): SyncDecision => ({
    case: c,
    billing: next,
    team: teamChange,
    attempt: attemptMove,
    cleanup,
    fences,
    followUps: [...next.pendingActions, ...extra],
    log,
  });

  const setTeam = (plan: string, limit: number | null) => {
    if (plan !== team.plan || limit !== team.limit) teamChange = { plan, limit };
  };
  // A_S moves only from the states the case names; any other state is left alone.
  const move = (from: readonly AttemptState[], to: AttemptState): SyncDecision["attempt"] => {
    if (attempt && from.includes(attempt.state))
      return { id: attempt.id, from: attempt.state, to, fields: { subscriptionId: sub.id } };
    return null;
  };
  const ownerFields = () => {
    next.ownerStatus = sub.status;
    next.currentPeriodEnd = sub.currentPeriodEnd;
    next.cancelsAt = sub.cancelsAt;
    // The payer's contact, kept only while there is a subscription to contact them about.
    if (hasEnded(sub.status)) next.billingEmail = null;
    else if (sub.billingEmail !== null) next.billingEmail = sub.billingEmail;
  };

  // 1. S is O.
  if (billing.ownerSubscriptionId === sub.id) {
    ownerFields();
    if (sub.status === "active" || sub.status === "trialing") {
      const p = planFor(sub);
      next.plan = p.id;
      setTeam(p.id, p.limit);
    } else if (sub.status !== "past_due") {
      // No longer live: back to the base. O stays recorded, so a new checkout is allowed.
      if (billing.basePlan === null) log.push({ level: "error", message: "owner ended but no base plan is recorded" });
      else setTeam(billing.basePlan, billing.baseLimit);
    }
    return done("1", null);
  }

  // 2. S is not O, or there is no O.
  const live = isLive(sub.status);
  const paid = sub.paymentStatus === "paid";

  if (sub.status === "incomplete" || (live && !paid)) {
    if (live)
      log.push({ level: "error", message: `subscription ${sub.id} is ${sub.status} but its session is not paid` });
    return done("2a", move(["reserving", "pending"], "processing"));
  }
  if (sub.status === "incomplete_expired") {
    return done("2b", move(["reserving", "pending", "processing"], "failed"));
  }
  if (!live) {
    // canceled, unpaid or paused: S never owned the team.
    return done("2c", move(["reserving", "pending", "processing"], "failed"));
  }

  // A former owner whose takeover cancellation is still pending is being canceled, so it never owned the team
  // after it was superseded (2d: the cancellation is there so it "cannot come back to life"). Treat it as
  // 2c until the action runs: no takeover, which would hand the queued cancellation the current owner, and no
  // duplicate, which would refund its long-past first invoice. pendingActions is part of the billing item, and
  // completeAction advances its version, so this check is fenced by the version the decision commits on. Once the
  // cancellation has run, S is canceled in Stripe and every later sync is 2c anyway.
  if (billing.pendingActions.some((a) => a.kind === "cancel_subscription" && a.subscriptionId === sub.id)) {
    log.push({
      level: "warn",
      message: `subscription ${sub.id} is ${sub.status} but its cancellation from a takeover is still pending`,
    });
    return done("2c", null);
  }

  const nonTerminal: AttemptState[] = ["reserving", "pending", "processing"];
  // A subscription recorded as a duplicate stays one: its refund may already be queued, so it never takes ownership,
  // even once the owner it duplicated has ended. The cleanup row is only ever written by a sync commit, which
  // advances the billing version, so its absence here is fenced by the version this decision commits on.
  // O's status is the one fetched in this sync when there is one: O may have ended in Stripe before its own event
  // arrives, and a paid S must not be refunded as a duplicate of an owner that is already gone.
  const recordedLive = billing.ownerSubscriptionId !== null && isLive(billing.ownerStatus);
  const ownerStatus = input.ownerStatus === undefined ? billing.ownerStatus : input.ownerStatus;
  const ownerLive = billing.ownerSubscriptionId !== null && isLive(ownerStatus);
  if (recordedLive && !ownerLive)
    log.push({
      level: "warn",
      message: `owner ${billing.ownerSubscriptionId} is ${ownerStatus ?? "gone"} in Stripe but recorded ${billing.ownerStatus}`,
    });
  if (!ownerLive && !input.cleanupExists) {
    // 2d. Takeover. The team is at its base while no owner is live, so its current plan is the base, unless O is
    // still recorded live (its end is not synced yet): the team then still has O's plan, and the base is the one
    // recorded when O took over.
    const p = planFor(sub);
    const previous = billing.ownerSubscriptionId;
    const keepBase = recordedLive && billing.basePlan !== null;
    next.ownerSubscriptionId = sub.id;
    next.plan = p.id;
    next.basePlan = keepBase ? billing.basePlan : team.plan;
    next.baseLimit = keepBase ? billing.baseLimit : team.limit;
    ownerFields();
    setTeam(p.id, p.limit);
    const transition = move(nonTerminal, "complete");
    if (!transition)
      log.push({
        level: "warn",
        message: `subscription ${sub.id} took ownership; its attempt ${sub.attemptId ?? "(none)"} is ${attempt?.state ?? "missing"}`,
      });
    // Follow-ups are persisted in the same commit, so they survive a crash or a failed call after it.
    const actions: PendingAction[] = [];
    if (previous !== null && (ownerStatus === "unpaid" || ownerStatus === "paused"))
      actions.push({ kind: "cancel_subscription", subscriptionId: previous });
    if (current && current.id !== attempt?.id) {
      fences.push({ id: current.id, state: current.state });
      if (current.state === "reserving" || current.state === "pending")
        actions.push({ kind: "expire_session", attemptId: current.id, sessionId: current.sessionId });
    }
    next.pendingActions = [
      ...billing.pendingActions,
      ...actions.filter((a) => !billing.pendingActions.some((b) => sameAction(a, b))),
    ];
    return done("2d", transition);
  }

  // 2e. Duplicate: S is live and paid while O is live (or S was recorded as one). S cannot change entitlements;
  // record its cleanup first.
  if (!input.cleanupExists) {
    cleanup = {
      subscriptionId: sub.id,
      team: billing.team,
      attemptId: attempt?.id ?? sub.attemptId,
      invoiceId: sub.firstInvoice?.id ?? null,
      paymentIntentId: sub.firstInvoice?.paymentIntentId ?? null,
      amount: sub.firstInvoice?.amount ?? null,
      canceled: false,
      refundIds: [],
      refunded: false,
      state: "open",
      failures: 0,
      lastError: null,
      createdAt: now,
      reopenedAt: null,
      version: 0,
    };
  }
  extra.push({ kind: "cleanup", subscriptionId: sub.id });
  return done("2e", move(nonTerminal, "duplicate"));
}

/**
 * Cleanup rows move open -> open (progress), open -> done, done -> open (a refund failed after done) and
 * open -> needs_operator (its refunds reached the cap). needs_operator is terminal: nothing moves out of it.
 */
export const cleanupMayMove = (from: CleanupState, to: CleanupState): boolean =>
  from === "open" || (from === "done" && to === "open");

/** The state a transition leaves the attempt in: the new state and fields, and a TTL once terminal. */
export function transitioned(a: Attempt, to: AttemptState, fields: AttemptFields, now: number): Attempt {
  return {
    ...a,
    ...fields,
    state: to,
    updatedAt: now,
    ttl: isTerminal(to) ? Math.floor(now / 1000) + ATTEMPT_TTL_SECONDS : a.ttl,
  };
}
