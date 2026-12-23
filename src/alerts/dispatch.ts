// Run one channel delivery inside its destination's lane, under the delivery
// record's lease, and end the run with exactly one durable transition: done,
// dead (dead letter), or the next chain step (one retry job). Shared by the
// router and the retry handler. state.ts explains the ownership model.
import { randomUUID } from "node:crypto";
import type { Logger } from "../log.js";
import { deliverToChannel, type DeliverDeps } from "./deliver.js";
import type { AlertEnvelope } from "./envelope.js";
import type { DestinationLanes } from "./lanes.js";
import type { MetricFn } from "./metrics.js";
import {
  MAX_ATTEMPTS,
  MAX_JOB_AGE_MS,
  retryDelaySeconds,
  type DeadLetter,
  type DeadLetterQueue,
  type DeliveryJob,
  type OpsAlarm,
  type RetryQueue,
} from "./retry.js";
import { DNS_TIMEOUT_MS } from "./sinks/destination.js";
import { PermanentError, REQUEST_TIMEOUT_MS, RetryableError, errorCode } from "./sinks/http.js";
import type { DeadIntent } from "./state.js";
import { alertId, destinationKey, type DeliveryChannel } from "./types.js";

export interface DispatchDeps extends DeliverDeps {
  lanes: DestinationLanes;
  retry: RetryQueue;
  deadLetters: DeadLetterQueue;
  opsAlarm: OpsAlarm;
  logger: Logger;
  metric: MetricFn;
  now?: () => number;
}

/**
 * How long a run owns its delivery. Longer than any run: without a deadline a
 * run makes at most four requests (a Discord edit and replacement post, each
 * with one inline 429 wait) after one bounded lookup. The SQS visibility
 * timeouts of the router and retry queues must exceed it, so a crashed run's
 * redelivered message finds the lease expired.
 */
export const LEASE_MS = 60_000;
/** A delivery starts only with this much of the invocation left: one request and its lookup. */
export const MIN_DELIVERY_MS = REQUEST_TIMEOUT_MS + DNS_TIMEOUT_MS;
/** Kept back from the invocation's end for the queue send and state write that end a run. */
export const SETTLE_RESERVE_MS = 3000;
/** Deferrals wait at least this long, so their job rarely arrives before the run that sent it commits. */
const MIN_DEFER_S = 1;

/** A delay in ms that can be persisted and compared: finite and not negative, else undefined. */
function validDelay(ms: number | undefined): number | undefined {
  return ms !== undefined && Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

/** The wall-clock deadline for deliveries in an invocation, or undefined without a Lambda context. */
export function invocationDeadline(context?: { getRemainingTimeInMillis(): number }): number | undefined {
  return context === undefined ? undefined : Date.now() + context.getRemainingTimeInMillis() - SETTLE_RESERVE_MS;
}

export type DispatchOutcome = "delivered" | "already" | "retrying" | "deferred" | "dead" | "skipped";

/**
 * A job for a chain step that has not committed yet: the run that sent it is
 * still finishing (or crashed before committing, and its own message will be
 * redelivered). The retry handler fails the record so SQS offers it again later.
 */
export class EarlyJobError extends Error {
  constructor() {
    super("job arrived before its chain step committed");
    this.name = "EarlyJobError";
  }
}

export interface Attempt {
  /** The chain step this run carries: 0 from the router, the job's `seq` from a retry. */
  seq: number;
  firstFailedAt?: string;
  /** Wall-clock epoch ms by which requests must finish (invocationDeadline). */
  deadline?: number;
}

/**
 * Deliver, or queue the delivery for later. Throws when the retry queue,
 * dead-letter queue or state store fails, so the caller fails its SQS record
 * and the run is repeated from the same chain step; and EarlyJobError.
 */
export async function dispatch(
  e: AlertEnvelope,
  channel: DeliveryChannel,
  at: Attempt,
  deps: DispatchDeps,
): Promise<DispatchOutcome> {
  const dest = destinationKey(e.team_id, channel.name);
  const id = alertId(e);
  const clock = deps.now ?? Date.now;
  const nowIso = () => new Date(clock()).toISOString();
  const fields = { team: e.team_id, monitor: e.monitor, channel: channel.name, type: channel.type, alert_id: id };

  return deps.lanes.run(dest, async () => {
    const owner = randomUUID();
    const got = await deps.state.acquire(id, channel.name, { owner, seq: at.seq, leaseMs: LEASE_MS });
    if (got.outcome === "early") {
      throw new EarlyJobError();
    } else if (got.outcome !== "acquired") {
      // A duplicate or superseded copy, or the same step running elsewhere.
      deps.logger.info("delivery run skipped", { ...fields, seq: at.seq, outcome: got.outcome });
      deps.metric("DeliverySkipped", { outcome: got.outcome }, 1, fields);
      return got.outcome === "done" ? "already" : "skipped";
    }
    const record = got.record;
    const attempts = record.attempts ?? 0;
    const firstFailedAt = record.terminal?.firstFailedAt ?? at.firstFailedAt ?? nowIso();
    const job = (seq: number, attempt: number, error: string): DeliveryJob => ({
      schema: "lookout.delivery.v1",
      job_id: `${id}:${channel.name}:${seq}`,
      alert_id: id,
      envelope: e,
      channel: channel.name,
      seq,
      attempt,
      first_failed_at: firstFailedAt,
      last_error: error,
    });

    /** Send the next step's job, then advance the record to it. */
    async function next(made: number, error: string, delaySeconds: number, notBefore?: number): Promise<void> {
      const seq = at.seq + 1;
      await deps.retry.send(job(seq, made, error), delaySeconds);
      if (!(await deps.state.settle(id, channel.name, owner, { status: "next", seq, attempts: made, notBefore }))) {
        // The lease expired and another run took this step; its outcome stands and this job goes stale.
        deps.logger.info("delivery lease lost before commit", { ...fields, seq: at.seq });
      }
    }

    /**
     * Record the terminal intent under the lease, then publish it. If publishing
     * or the terminal write fails, the redelivered run finds the intent and
     * publishes the same letter again without another provider request.
     */
    async function dead(reason: DeadLetter["reason"], made: number, error: string): Promise<"dead" | "skipped"> {
      const intent: DeadIntent = { reason, attempt: made, error, failedAt: nowIso(), firstFailedAt };
      if (await deps.state.checkpoint(id, channel.name, owner, { terminal: intent })) {
        return await publishDead(intent);
      } else {
        // The lease expired and another run took this step; its outcome stands.
        deps.logger.info("delivery lease lost before commit", { ...fields, seq: at.seq });
        return "skipped";
      }
    }

    /** Publish the dead letter (same letter_id and content on every repeat), then commit the terminal state. */
    async function publishDead(intent: DeadIntent): Promise<"dead"> {
      const reason = intent.reason as DeadLetter["reason"];
      await deps.deadLetters.send({
        schema: "lookout.dead-letter.v1",
        letter_id: `${id}:${channel.name}`,
        reason,
        job: job(at.seq, intent.attempt, intent.error),
        failed_at: intent.failedAt,
      });
      if (!(await deps.state.settle(id, channel.name, owner, { status: "dead" }))) {
        deps.logger.info("delivery lease lost before commit", { ...fields, seq: at.seq });
      }
      // The delivery-gave-up alarm (infra/alarms.tf) matches this line's msg, type, reason and error:
      // it fires for what one customer's destination cannot explain. A refused destination raises
      // nothing; it is marked unhealthy.
      deps.logger.error("delivery dead-lettered", { ...fields, reason, attempt: intent.attempt, error: intent.error });
      deps.metric("DeliveryDeadLettered", { type: channel.type, reason }, 1, fields);
      return "dead";
    }

    async function health(mark: () => Promise<void>): Promise<void> {
      try {
        await mark();
      } catch (err) {
        deps.logger.error("channel health not recorded", { ...fields, error: errorCode(err) });
      }
    }

    try {
      if (record.terminal !== undefined) {
        // A run decided to dead-letter but did not commit: finish publishing it, request nothing.
        return await publishDead(record.terminal);
      }
      const now = clock();
      const wait = Math.max(deps.lanes.remaining(dest), (record.notBefore ?? 0) - now);
      const hasTime = at.deadline === undefined || at.deadline - Date.now() >= MIN_DELIVERY_MS;
      if (now - (record.firstAt ?? now) > MAX_JOB_AGE_MS) {
        return await dead("expired", attempts, "delivery expired");
      } else if (wait > 0 || !hasTime) {
        // Held off by a Retry-After, or out of time: no request, no attempt counted.
        const delay = wait > 0 ? Math.max(MIN_DEFER_S, retryDelaySeconds(0, wait)) : MIN_DEFER_S;
        await next(attempts, wait > 0 ? "destination in backoff" : "deferred: out of time", delay);
        deps.metric("DeliveryDeferred", { type: channel.type }, 1, fields);
        return "deferred";
      }
      let failure: unknown;
      let failed = false;
      try {
        await deliverToChannel(e, channel, deps, { owner, record, call: { deadline: at.deadline } });
      } catch (err) {
        failed = true;
        failure = err;
      }
      const made = attempts + 1;
      // The response's arrival, not the request's start: a Retry-After counts from here.
      const failedAt = clock();
      if (!failed) {
        // If this write fails the record is redelivered and the run repeats: at least once.
        await deps.state.settle(id, channel.name, owner, { status: "done" });
        await health(() => deps.state.markHealthy(e.team_id, channel.name));
        deps.metric("Delivered", { type: channel.type }, 1, { ...fields, attempt: made });
        return "delivered";
      }
      const error = errorCode(failure);
      if (failure instanceof PermanentError) {
        await health(() => deps.state.markUnhealthy(e.team_id, channel.name, { reason: error, at: nowIso() }));
        return await dead("rejected", made, error);
      } else if (made >= MAX_ATTEMPTS) {
        return await dead("exhausted", made, error);
      } else {
        const retryAfter = failure instanceof RetryableError ? validDelay(failure.retryAfterMs) : undefined;
        if (retryAfter !== undefined) deps.lanes.backoff(dest, retryAfter);
        // Persisted, so a fresh worker honours a Retry-After longer than SQS's 900 s delay cap.
        const notBefore = retryAfter !== undefined ? failedAt + retryAfter : undefined;
        await next(made, error, retryDelaySeconds(made, retryAfter), notBefore);
        deps.logger.info("delivery queued for retry", { ...fields, attempt: made, error });
        deps.metric("DeliveryRetry", { type: channel.type }, 1, fields);
        return "retrying";
      }
    } catch (err) {
      // A queue or state failure: free the step for the redelivered message.
      await deps.state.release(id, channel.name, owner).catch(() => undefined);
      throw err;
    }
  });
}
