// The duplicate-cleanup sweeper and its Lambda entry point (infra/billing.tf,
// module "billing_sweeper"). Bundled to dist/billing-sweeper/index.mjs by scripts/build.ts.
//
// The webhook resumes an open cleanup row on every sync of its duplicate and on its refund events, but a row that no
// further event reaches would stay open: a refund POST that Stripe answers with a 500 and caches under its idempotency
// key keeps answering that 500 for 24 hours or more, longer than a sandbox's delivery retries last. Once an hour (an
// EventBridge schedule) this resumes every `open` row with the same resumeCleanup the webhook runs
// (src/billing/cleanup.ts), so it adds no step of its own: every write is still a versioned updateCleanup, every refund
// is still keyed `dup-refund-<S>-<n>` with n counted from Stripe's refund list, and a sweep that races a webhook
// delivery or another sweep loses a condition and re-reads instead of acting twice. An ambiguous refund failure (a 5xx
// or a network error) leaves n where it was, so the next sweep retries the same key until Stripe answers it, and a
// refund that the ambiguous answer actually made is found by the refund listing before any new one is sent.
//
// A row whose refunds reach the cap (MAX_FAILED_REFUNDS in src/billing/cleanup.ts) moves to the terminal
// needs_operator state instead of being refunded again; openCleanups never lists it, so no later sweep touches it.
//
// A row still open 24 hours after it opened (created_at, or reopened_at for a reopened row) is logged at error level
// on every sweep, with OVERDUE_MESSAGE; the metric filter and alarm in infra/billing.tf page an operator on that line,
// and docs/self-hosting.md ("Duplicate cleanup") is the runbook. A step that fails is recorded on the row by resumeCleanup
// and does not stop the sweep: the other rows are still resumed, and the overdue check runs for the failed row too.
// A failure that a retry under the same key would not cure (an SSM or Stripe authentication or permission error, a
// store error) fails the invocation once every row has been tried, as does a failure to list the rows, and the
// sweeper's error alarm reports it within the hour.
//
// The same hourly run compares each paid plan's price in Stripe with the one the public GET /plans states, which never
// asks Stripe itself (checkedPrice in src/billing/catalogue.ts), so a difference is noticed whether or not anyone lists
// the plans or upgrades. It runs after the rows, within RESERVE_MS, and only where billing is on. A comparison that fails,
// for any reason, never fails the run, since the refunds and cancels do not depend on it: it is logged with
// PRICE_CHECK_FAILED_MESSAGE. The price alarm in infra/billing.tf counts that line and a difference alike, and fires
// when two of the last three hours had either.
//
// Wiring, from the environment infra/billing.tf sets:
//   LOOKOUT_TEAMS_TABLE                the teams table (the BILLING_CLEANUP partition is the only one its role reaches)
//   LOOKOUT_STRIPE_API_KEY_PARAMETER   the SSM SecureString holding the restricted key, read on the first Stripe call
//   LOOKOUT_BILLING_RETURN_URL         set where billing is on, as for the API: the prices are then compared
import type { Context } from "aws-lambda";
import type { CleanupRow } from "../domain/billing.js";
import { isPaid, PLANS } from "../domain/plans.js";
import { jsonLogger, type Logger } from "../log.js";
import { lazy, ssmParameterReader, type ParameterReader } from "../secrets/parameter.js";
import { DynamoBillingStore, documentClient } from "../store/dynamo.js";
import type { BillingStore } from "../store/types.js";
import { checkedPrice, PRICE_BUDGET_MS } from "./catalogue.js";
import { CleanupError, resumeCleanup, type CleanupOutcome } from "./cleanup.js";
import { isRetryable, keyOfMode, StripeError, StripeHttpClient, stripeModeFrom, type StripeClient } from "./stripe.js";

/** A row open longer than this is overdue: logged at error level on every sweep until it is done. */
export const OVERDUE_MS = 24 * 3600_000;
/** The log line infra/billing.tf's metric filter counts. Changing it changes the alarm. */
export const OVERDUE_MESSAGE = "billing cleanup open past 24 hours";
/** The log line infra/billing.tf's price filters count beside PRICE_MISMATCH_MESSAGE. Changing it changes the alarm. */
export const PRICE_CHECK_FAILED_MESSAGE = "plan price check failed";
/** Each row's Stripe calls share one budget, so one slow row cannot hold the rest past the Lambda's timeout. */
export const ROW_BUDGET_MS = 60_000;
/** The least budget a row is started with: room for its few Stripe calls when Stripe answers normally. */
export const MIN_ROW_BUDGET_MS = 10_000;
/** Kept back from every row's budget: room to record the last row's outcome, check the overdue rows and log. */
export const RESERVE_MS = 15_000;
/** A row is started only while this much of the invocation is left. */
export const MIN_START_MS = MIN_ROW_BUDGET_MS + RESERVE_MS;

export interface SweeperDeps {
  store: BillingStore;
  stripe: StripeClient;
  /** Compare the plans' prices with Stripe's on every sweep. Off where nothing is for sale: there may be no key. */
  checkPrices?: boolean;
  logger?: Logger;
  now?: () => number;
}

export interface SweepResult {
  /** Open rows listed at the start of the sweep. */
  open: number;
  /** Done now, or no longer there. */
  done: number;
  /** A refund is still in flight; its event or the next sweep carries the row on. */
  waiting: number;
  /** A step failed; resumeCleanup recorded it on the row. */
  failed: number;
  /** Not started for lack of time; the next sweep starts with them (see orderForSweep). */
  deferred: number;
  /** Still open after this sweep and open longer than OVERDUE_MS. */
  overdue: number;
  /** Moved to needs_operator by this sweep: its refunds reached the cap (src/billing/cleanup.ts). */
  needsOperator: number;
  /** Paid plans whose price Stripe was asked for and answered; 0 where billing is off. */
  pricesCompared: number;
}

/** An error's class for the log: its name (an AWS SDK error's is the exception's), else its constructor's. */
function errorKind(e: unknown): string {
  const name = (e as Error)?.name;
  return name && name !== "Error" ? name : ((e as Error)?.constructor?.name ?? "Error");
}

const failureKind = (e: unknown) => (e instanceof StripeError ? `StripeError ${e.status}` : errorKind(e));

/** When the row's current open period began: its creation, or its reopening if later. */
export const openSince = (row: Pick<CleanupRow, "createdAt" | "reopenedAt">) =>
  Math.max(row.createdAt, row.reopenedAt ?? 0);

/**
 * The order one sweep tries the rows in: by subscription id, starting just after `cursor` and wrapping around. A
 * sweep that runs out of time records the last row it started as the next cursor (BillingStore.setSweepCursor), so
 * the next sweep begins with the rows this one did not reach. The cursor moves on by the rows actually started,
 * whatever each one cost, so every open row is started within ceil(n / k) runs, where k is the fewest rows any of
 * those runs could start (at least one: a run starts a row while MIN_START_MS is left). A fixed order, or one moved
 * on by an estimate of the run's capacity, can give the same rows the time every hour and never reach the rest.
 */
export function orderForSweep<T extends Pick<CleanupRow, "subscriptionId">>(rows: T[], cursor: string | null): T[] {
  const sorted = [...rows].sort((a, b) =>
    a.subscriptionId < b.subscriptionId ? -1 : a.subscriptionId > b.subscriptionId ? 1 : 0,
  );
  let start = 0;
  if (cursor !== null) {
    const after = sorted.findIndex((r) => r.subscriptionId > cursor);
    start = after === -1 ? 0 : after;
  }
  return [...sorted.slice(start), ...sorted.slice(0, start)];
}

/** The next row's Stripe budget: its share of the time left over the rows left, within the per-row bounds. */
export const rowBudget = (remainingMs: number, rowsLeft: number) =>
  Math.min(ROW_BUDGET_MS, Math.max(MIN_ROW_BUDGET_MS, Math.floor((remainingMs - RESERVE_MS) / rowsLeft)));

/**
 * Compares every paid plan's price with Stripe's, in PRICE_BUDGET_MS altogether, and returns how many it compared. A
 * failed lookup is logged, never thrown, and the next hour asks again.
 */
async function comparePrices(stripe: StripeClient, logger: Logger): Promise<number> {
  const bounded = stripe.bounded(PRICE_BUDGET_MS);
  let compared = 0;
  for (const plan of PLANS.filter(isPaid)) {
    try {
      checkedPrice(logger, plan, await bounded.priceForLookupKey(plan.lookupKey));
      compared++;
    } catch (e) {
      logger.error(PRICE_CHECK_FAILED_MESSAGE, { plan: plan.id, kind: failureKind(e) });
    }
  }
  return compared;
}

/**
 * One sweep: resumes every open cleanup row in orderForSweep's order, each with rowBudget of the time left, while
 * `remainingMs()` leaves room for another row, logs each row that is still open and overdue, then compares the prices.
 */
export function createCleanupSweeper(deps: SweeperDeps) {
  const { store } = deps;
  const logger = deps.logger ?? jsonLogger;
  const now = deps.now ?? Date.now;

  return async (remainingMs: () => number = () => Infinity): Promise<SweepResult> => {
    const rows = orderForSweep(await store.openCleanups(), await store.sweepCursor());
    const result: SweepResult = {
      open: rows.length,
      done: 0,
      waiting: 0,
      failed: 0,
      deferred: 0,
      overdue: 0,
      needsOperator: 0,
      pricesCompared: 0,
    };
    /** Failures a retry under the same key will not cure (a key or grant that is wrong, a store error). */
    const broken: string[] = [];
    /** The last row this sweep started: where the next one continues if this one runs out of time. */
    let lastStarted: string | null = null;
    for (const [i, listed] of rows.entries()) {
      const subscription = listed.subscriptionId;
      let current: CleanupRow | null = listed;
      const left = remainingMs();
      if (left < MIN_START_MS) result.deferred++;
      else {
        lastStarted = subscription;
        let outcome: CleanupOutcome | "failed";
        try {
          outcome = await resumeCleanup(
            { store, stripe: deps.stripe.bounded(rowBudget(left, rows.length - i)), logger, now },
            subscription,
          );
        } catch (e) {
          // resumeCleanup has logged a failed step and recorded it on the row; a store error is logged here.
          outcome = "failed";
          const kind = failureKind(e);
          logger.error("billing cleanup sweep: resume failed", { subscription, kind });
          if (!(e instanceof CleanupError) && !isRetryable(e)) broken.push(`${subscription} (${kind})`);
        }
        if (outcome === "needs_operator") result.needsOperator++;
        else result[outcome === "missing" ? "done" : outcome]++;
        if (outcome === "done" || outcome === "missing" || outcome === "needs_operator") current = null;
        else {
          // Re-read for the overdue check: the row may have moved, or been reopened, while it was resumed.
          try {
            current = await store.getCleanup(subscription);
          } catch {
            current = listed;
          }
        }
      }
      if (current?.state === "open" && now() - openSince(current) > OVERDUE_MS) {
        result.overdue++;
        logger.error(OVERDUE_MESSAGE, {
          subscription,
          team: current.team,
          open_since: new Date(openSince(current)).toISOString(),
          reopened: current.reopenedAt !== null,
          hours_open: Math.floor((now() - openSince(current)) / 3600_000),
          canceled: current.canceled,
          refund_ids: current.refundIds,
          failures: current.failures,
          // Stripe errors are recorded by status, type, code and request ID only (src/billing/stripe.ts), never
          // Stripe's own text, so this carries no part of the key.
          last_error: current.lastError,
        });
      }
    }
    if (result.deferred > 0 && lastStarted !== null) {
      try {
        await store.setSweepCursor(lastStarted);
      } catch (e) {
        // Without the cursor the next sweep starts from the first row again, and the deferred rows can starve.
        const kind = errorKind(e);
        logger.error("billing cleanup sweep: cursor not saved", { after: lastStarted, kind });
        broken.push(`sweep cursor (${kind})`);
      }
    }
    if (deps.checkPrices) result.pricesCompared = await comparePrices(deps.stripe, logger);
    logger.info("billing cleanup sweep", { ...result });
    // Every row has been tried and checked; now fail the invocation, so the sweeper's error alarm reports a
    // configuration problem within the hour instead of 24 hours later through the overdue alarm.
    if (broken.length) throw new Error(`billing cleanup sweep: ${broken.length} step(s) failed: ${broken.join(", ")}`);
    return result;
  };
}

/**
 * The deployed configuration (infra/billing.tf): the table and the key's parameter are required. LOOKOUT_STRIPE_MODE,
 * when set, refuses a key of the other mode, as the API does (src/billing/stripe.ts, keyOfMode).
 */
export function sweeperConfig(env: Record<string, string | undefined>) {
  const missing = ["LOOKOUT_TEAMS_TABLE", "LOOKOUT_STRIPE_API_KEY_PARAMETER"].filter((k) => !env[k]);
  if (missing.length) throw new Error(`missing configuration: ${missing.join(", ")}`);
  return {
    table: env.LOOKOUT_TEAMS_TABLE!,
    apiKeyParameter: env.LOOKOUT_STRIPE_API_KEY_PARAMETER!,
    mode: stripeModeFrom(env.LOOKOUT_STRIPE_MODE),
    checkPrices: Boolean(env.LOOKOUT_BILLING_RETURN_URL),
  };
}

/** The sweep the Lambda runs, wired from `env`; the key is read from SSM on the first Stripe call, not at cold start. */
export function sweeperFromEnv(env: Record<string, string | undefined>, read: ParameterReader = ssmParameterReader()) {
  const c = sweeperConfig(env);
  return createCleanupSweeper({
    store: new DynamoBillingStore(documentClient(), c.table),
    stripe: new StripeHttpClient({ apiKey: lazy(keyOfMode(c.mode, () => read(c.apiKeyParameter))) }),
    checkPrices: c.checkPrices,
  });
}

let sweep: ReturnType<typeof createCleanupSweeper> | undefined;

export async function handler(_event: unknown, context?: Pick<Context, "getRemainingTimeInMillis">) {
  sweep ??= sweeperFromEnv(process.env);
  return sweep(context ? () => context.getRemainingTimeInMillis() : undefined);
}
