// The retry handler: the Lambda behind the retry queue. Each record is one
// DeliveryJob (one alert, one channel). The channel is looked up again, so a
// rotated webhook is used and a deleted channel or monitor drops the job.
// Deliveries run in the same per-destination lanes as the router's.
import type { Context, SQSBatchResponse, SQSEvent, SQSRecord } from "aws-lambda";
import type { ChannelSource } from "./channels.js";
import { EarlyJobError, dispatch, invocationDeadline, type DispatchDeps } from "./dispatch.js";
import { validateEnvelope, type AlertEnvelope } from "./envelope.js";
import type { DeliveryJob } from "./retry.js";
import { errorCode } from "./sinks/http.js";
import { alertId } from "./types.js";

export interface RetryHandlerDeps extends DispatchDeps {
  channels: ChannelSource;
}

/** The job, or why it is not one. The envelope is validated again: the queue is a trust boundary too. */
export function parseJob(
  body: string,
): { ok: true; job: DeliveryJob & { envelope: AlertEnvelope } } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return { ok: false, error: "body is not JSON" };
  }
  const j = raw as Partial<DeliveryJob>;
  if (typeof raw !== "object" || raw === null || j.schema !== "lookout.delivery.v1")
    return { ok: false, error: "not a lookout.delivery.v1 job" };
  if (typeof j.channel !== "string" || j.channel === "") return { ok: false, error: "job has no channel" };
  if (!Number.isInteger(j.attempt) || (j.attempt as number) < 0) return { ok: false, error: "job attempt is invalid" };
  if (!Number.isInteger(j.seq) || (j.seq as number) < 1) return { ok: false, error: "job seq is invalid" };
  if (typeof j.first_failed_at !== "string" || isNaN(Date.parse(j.first_failed_at)))
    return { ok: false, error: "job first_failed_at is invalid" };
  const v = validateEnvelope(j.envelope);
  if (!v.ok || v.value.kind !== "alert") return { ok: false, error: "job envelope is not a valid alert" };
  if (j.alert_id !== alertId(v.value)) return { ok: false, error: "job alert_id does not match its envelope" };
  return { ok: true, job: { ...(j as DeliveryJob), envelope: v.value } };
}

export function createRetryHandler(deps: RetryHandlerDeps) {
  const log = deps.logger;

  async function processRecord(record: SQSRecord, deadline: number | undefined): Promise<void> {
    const parsed = parseJob(record.body);
    if (!parsed.ok) {
      log.error("malformed delivery job dropped", { messageId: record.messageId, error: parsed.error });
      await deps.opsAlarm.raise({
        id: "malformed-delivery-job",
        title: "The retry queue carried a malformed delivery job",
        detail: { messageId: record.messageId, error: parsed.error },
      });
      return;
    }
    const { job } = parsed;
    const e = job.envelope;
    const channels = await deps.channels.monitorChannels(e.team_id, e.monitor);
    const channel = channels?.find((c) => c.name === job.channel);
    if (!channel) {
      log.info("channel or monitor gone; retry dropped", {
        team: e.team_id,
        monitor: e.monitor,
        channel: job.channel,
        alert_id: job.alert_id,
      });
      return;
    }
    await dispatch(e, channel, { seq: job.seq, firstFailedAt: job.first_failed_at, deadline }, deps);
  }

  return async (event: SQSEvent, context?: Pick<Context, "getRemainingTimeInMillis">): Promise<SQSBatchResponse> => {
    const deadline = invocationDeadline(context);
    const failed: string[] = [];
    await Promise.all(
      event.Records.map(async (record) => {
        try {
          await processRecord(record, deadline);
        } catch (err) {
          failed.push(record.messageId);
          if (err instanceof EarlyJobError) {
            log.info("retry job early; SQS will offer it again", { messageId: record.messageId });
          } else {
            log.error("retry record failed", { messageId: record.messageId, error: errorCode(err) });
          }
        }
      }),
    );
    return { batchItemFailures: failed.map((itemIdentifier) => ({ itemIdentifier })) };
  };
}
