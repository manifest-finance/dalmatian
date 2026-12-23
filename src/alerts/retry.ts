// Failed delivery -> retry queue -> dead-letter queue, as data.
//
// A delivery that fails retryably does not fail the router's SQS record (that
// would redeliver every channel of the alert and hold the batch); it becomes a
// DeliveryJob for that one channel on the retry queue, delayed by the
// destination's Retry-After or an exponential backoff. The retry handler
// consumes jobs the same way. After MAX_ATTEMPTS, or at once when the
// destination refuses permanently, the job is wrapped in a DeadLetter on the
// dead-letter queue and the ops alarm hook fires.
//
// Neither shape carries the channel secret: a job names the channel, and the
// retry handler looks the channel up again, so a rotated webhook is used and a
// deleted channel is dropped. Neither carries destination response text: errors
// are allowlisted codes (sinks/http.ts).
//
// The message is not the source of truth. Attempts, the chain step, the
// not-before time and terminal states live on the delivery record (state.ts),
// and a job is acted on only when its `seq` is the record's current step. So
// a duplicate copy of a job, or of the router record that produced it, cannot
// fork the chain, and SQS standard queues' at-least-once delivery is safe.
// `job_id` is stable per step and can serve as a FIFO deduplication id.
import type { Logger } from "../log.js";
import type { AlertEnvelope } from "./envelope.js";
import type { MetricFn } from "./metrics.js";

export interface DeliveryJob {
  schema: "lookout.delivery.v1";
  /** `<alert_id>:<channel>:<seq>`: one id per chain step. */
  job_id: string;
  alert_id: string;
  envelope: AlertEnvelope;
  channel: string;
  /** The chain step this job runs; it runs only while the delivery record is at this step. */
  seq: number;
  /** Delivery attempts made so far, for operators. The record's count is authoritative. */
  attempt: number;
  first_failed_at: string;
  /** The last error, as an allowlisted code (sinks/http.ts errorCode). */
  last_error: string;
}

export interface DeadLetter {
  schema: "lookout.dead-letter.v1";
  /** `<alert_id>:<channel>`: at most one delivery's letter is meaningful; consumers dedupe on it. */
  letter_id: string;
  /**
   * exhausted: MAX_ATTEMPTS retryable failures. rejected: the destination
   * refused it permanently. expired: older than MAX_JOB_AGE_MS.
   */
  reason: "exhausted" | "rejected" | "expired";
  job: DeliveryJob;
  failed_at: string;
}

/** SQS in production (DelaySeconds caps at 900); in memory for tests and local runs. */
export interface RetryQueue {
  send(job: DeliveryJob, delaySeconds: number): Promise<void>;
}
export interface DeadLetterQueue {
  send(letter: DeadLetter): Promise<void>;
}

/** An operations alarm for Dalmatian's operators, never a customer alert. */
export interface OpsAlarmEvent {
  /** Stable per condition, so the pager dedupes repeats: `deadman:<entry>`, `malformed-envelope`. */
  id: string;
  /**
   * Stable per transition of the condition (raise or resolve), when it has
   * one, so a transition delivered twice (sent, then the confirmation lost)
   * pages once.
   */
  transition?: string;
  title: string;
  detail: Record<string, unknown>;
  resolved?: boolean;
}
/**
 * Ops alarms are CloudWatch: LogOpsAlarm writes a structured log line and an
 * EMF metric, and CloudWatch alarms on those metrics go to the ops
 * topic, deduplicated by condition. Systemic delivery failures
 * page from the alarms in infra/alarms.tf (delivery-gave-up, delivery-backlog,
 * the delivery DLQ), never one customer's broken destination: that marks the
 * channel unhealthy instead (state.ts).
 */
export interface OpsAlarm {
  raise(alarm: OpsAlarmEvent): Promise<void>;
}

export const MAX_ATTEMPTS = 8;
/**
 * A delivery not finished this long after its first run is dead-lettered
 * (expired), however many attempts it made: deferrals (backoff, out of
 * time, a long Retry-After) do not count as attempts, so this bounds them.
 */
export const MAX_JOB_AGE_MS = 6 * 3600 * 1000;
export const BASE_DELAY_S = 30;
/** SQS's DelaySeconds ceiling. */
export const MAX_DELAY_S = 900;

/**
 * Delay before the next attempt, after `attempts` attempts: 30 s doubling to
 * 15 min, and never less than the destination's Retry-After. Eight attempts
 * span about 45 minutes.
 */
export function retryDelaySeconds(attempts: number, retryAfterMs?: number): number {
  const backoff = BASE_DELAY_S * 2 ** Math.max(0, attempts - 1);
  const asked = retryAfterMs === undefined ? 0 : Math.ceil(retryAfterMs / 1000);
  return Math.min(MAX_DELAY_S, Math.max(backoff, asked));
}

/** Writes a structured error line and an EMF metric; a CloudWatch alarm on the metric pages. */
export class LogOpsAlarm implements OpsAlarm {
  constructor(
    private readonly logger: Logger,
    private readonly metric: MetricFn,
  ) {}

  async raise(alarm: OpsAlarmEvent): Promise<void> {
    this.logger.error("ops alarm", {
      alarm: alarm.id,
      ...(alarm.transition !== undefined ? { transition: alarm.transition } : {}),
      title: alarm.title,
      resolved: alarm.resolved ?? false,
      ...alarm.detail,
    });
    this.metric(alarm.resolved ? "OpsAlarmResolved" : "OpsAlarm", { alarm: alarm.id.split(":")[0] }, 1, {
      id: alarm.id,
    });
  }
}

export class MemoryRetryQueue implements RetryQueue {
  readonly sent: { job: DeliveryJob; delaySeconds: number }[] = [];
  async send(job: DeliveryJob, delaySeconds: number): Promise<void> {
    this.sent.push({ job: structuredClone(job), delaySeconds });
  }
}

export class MemoryDeadLetterQueue implements DeadLetterQueue {
  readonly letters: DeadLetter[] = [];
  async send(letter: DeadLetter): Promise<void> {
    this.letters.push(structuredClone(letter));
  }
}

export class RecordingOpsAlarm implements OpsAlarm {
  readonly raised: OpsAlarmEvent[] = [];
  async raise(alarm: OpsAlarmEvent): Promise<void> {
    this.raised.push(structuredClone(alarm));
  }
}
