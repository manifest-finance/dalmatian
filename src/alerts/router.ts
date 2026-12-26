// The router: the Lambda behind the alert bus's SQS queue. It
// has EventBridge-event parsing, partial-batch
// responses (a failed record is reported in batchItemFailures so SQS retries it
// alone and it reaches the queue's DLQ after its maximum receives), the
// invocation time budget, heartbeats feeding the dead-man check, and nothing
// dropped silently. For each event:
//
// 1. Validate against lookout.alert.v1. An invalid envelope raises an ops alarm
//    (it is our engine's bug) and is not retried: it will never validate.
// 2. Dedupe on (team, monitor, tx, log_index): a second event for the same
//    alert is dropped; a retry of the claiming event resumes.
// 3. Look the monitor's channels up for the team now, not from bundled config.
//    An alert for a deleted team is dropped here: its history is gone, and
//    nothing would delete a row written after that.
// 4. Record history before any delivery, so `status` and `alerts` show the
//    alert even if every channel fails, or if the lookup did (the record then
//    fails and is retried).
// 5. Deliver to every channel concurrently in per-destination lanes. A failed
//    delivery becomes a retry job for that channel alone; the record fails
//    only if a step before delivery fails or a job cannot be queued. A
//    redelivered record re-runs only the channels whose delivery record is
//    still at step 0 (state.ts), so it never forks a retry chain.
// 6. Beside the deliveries, store the date of each monitor's latest alert,
//    which `status` shows once the alert itself has expired. Best effort: it
//    holds up nothing, and a failure is only logged. `status` also reads
//    history, so a missed date matters only if the monitor then stays quiet
//    until that alert expires (scripts/seed-last-alerts.ts repairs it).
//
// A malformed envelope is logged by its errors, size and hash only: its body
// is arbitrary input and may carry anything.
import type { Context, SQSBatchResponse, SQSEvent, SQSRecord } from "aws-lambda";
import { bestEffort } from "../best-effort.js";
import { warn } from "../log.js";
import type { ChannelSource } from "./channels.js";
import { matchesEntry, type DeadmanEntry, type DeadmanStore } from "./deadman.js";
import { createHash } from "node:crypto";
import { dispatch, invocationDeadline, type DispatchDeps } from "./dispatch.js";
import { validateEnvelope, type AlertEnvelope, type HeartbeatEnvelope } from "./envelope.js";
import type { AlertHistory } from "./history.js";
import { errorCode } from "./sinks/http.js";
import { alertId, toHistoryAlert, type DeliveryChannel } from "./types.js";

export interface RouterDeps extends DispatchDeps {
  history: AlertHistory;
  channels: ChannelSource;
  deadman?: { entries: DeadmanEntry[]; store: Pick<DeadmanStore, "recordSeen"> };
}

type Parsed = { eventId?: string; detail?: unknown; error?: string };

function parseBody(body: string): Parsed {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { error: "body is not JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { error: "body is not an EventBridge event" };
  }
  const event = parsed as { id?: unknown; detail?: unknown };
  const eventId = typeof event.id === "string" && event.id !== "" ? event.id : undefined;
  return event.detail === undefined ? { eventId, error: "event has no detail" } : { eventId, detail: event.detail };
}

interface Task {
  record: SQSRecord;
  envelope: AlertEnvelope;
  channel: DeliveryChannel;
}

/** The longest an invocation waits for the last-alert dates, counted from when its deliveries start. */
export const LAST_ALERT_WAIT_MS = 2000;

export function createRouter(deps: RouterDeps) {
  const log = deps.logger;

  async function heartbeat(h: HeartbeatEnvelope): Promise<void> {
    for (const entry of deps.deadman?.entries ?? []) {
      if (matchesEntry(entry, h)) await deps.deadman!.store.recordSeen(entry.id, h.occurred_at);
    }
  }

  /** Step 6: one write per monitor, however many of its alerts the batch held. Never rejects. */
  async function keepLastAlerts(alerts: AlertEnvelope[], deadline: number | undefined): Promise<void> {
    const latest = new Map<string, { team: string; monitor: string; at: string }>();
    for (const e of alerts) {
      const key = JSON.stringify([e.team_id, e.monitor]);
      const at = latest.get(key)?.at;
      if (at === undefined || Date.parse(e.occurred_at) > Date.parse(at)) {
        latest.set(key, { team: e.team_id, monitor: e.monitor, at: e.occurred_at });
      }
    }
    const wait = deadline === undefined ? LAST_ALERT_WAIT_MS : Math.min(LAST_ALERT_WAIT_MS, deadline - Date.now());
    await Promise.all(
      [...latest.values()].map(async ({ team, monitor, at }) => {
        const failure = await bestEffort(() => deps.history.recordLastAlert(team, monitor, at), Math.max(0, wait));
        if (failure) warn(log, "last alert date not stored", { team, monitor, error: errorCode(failure) });
      }),
    );
  }

  /** Steps 1-4 for one record. Adds its alert to `alerts`; returns its deliveries; throws to fail the record. */
  async function prepare(record: SQSRecord, alerts: AlertEnvelope[]): Promise<Task[]> {
    const parsed = parseBody(record.body);
    const result =
      parsed.error === undefined ? validateEnvelope(parsed.detail) : { ok: false as const, errors: [parsed.error] };
    if (!result.ok) {
      const body = String(record.body);
      log.error("malformed envelope", {
        messageId: record.messageId,
        errors: result.errors.slice(0, 10),
        bytes: Buffer.byteLength(body, "utf8"),
        sha256: createHash("sha256").update(body).digest("hex"),
      });
      deps.metric("MalformedEnvelope", { stage: "validate" }, 1, { messageId: record.messageId });
      await deps.opsAlarm.raise({
        id: "malformed-envelope",
        title: "The alert bus carried an envelope that is not lookout.alert.v1",
        detail: { messageId: record.messageId, errors: result.errors.slice(0, 10) },
      });
      return [];
    }
    const e = result.value;
    if (e.kind === "heartbeat") {
      await heartbeat(e);
      return [];
    }
    const id = alertId(e);
    const fields = { messageId: record.messageId, team: e.team_id, monitor: e.monitor, alert_id: id };
    const owner = parsed.eventId ?? `sqs-${record.messageId}`;
    if ((await deps.state.claimAlert(id, owner)) === "duplicate") {
      log.info("duplicate alert dropped", fields);
      deps.metric("DuplicateAlert", { stage: "dedupe" }, 1, fields);
      return [];
    }
    let channels: DeliveryChannel[] | null = null;
    let failure: unknown;
    try {
      channels = await deps.channels.monitorChannels(e.team_id, e.monitor);
      if (channels === null && (await deps.channels.teamDeleted(e.team_id))) {
        log.info("team deleted; alert dropped", fields);
        return [];
      }
    } catch (err) {
      failure = err ?? new Error("channel lookup failed");
    }
    await deps.history.record(e.team_id, toHistoryAlert(e));
    if (failure !== undefined) throw failure;
    if (channels === null) {
      // Deleted between the engine matching and now: recorded, nowhere to deliver.
      log.info("monitor no longer exists; alert recorded, not delivered", fields);
      return [];
    }
    alerts.push(e);
    return channels.map((channel) => ({ record, envelope: e, channel }));
  }

  return async (event: SQSEvent, context?: Pick<Context, "getRemainingTimeInMillis">): Promise<SQSBatchResponse> => {
    const failed = new Set<string>();
    const tasks: Task[] = [];
    const alerts: AlertEnvelope[] = [];
    // Records are prepared in order, so two events for one monitor reach its
    // lanes in the order they arrived.
    for (const record of event.Records) {
      try {
        tasks.push(...(await prepare(record, alerts)));
      } catch (err) {
        failed.add(record.messageId);
        log.error("record failed before delivery", { messageId: record.messageId, error: errorCode(err) });
        deps.metric("RouterFailure", { stage: "prepare" }, 1, { messageId: record.messageId });
      }
    }
    // Without a Lambda context (tests, local runs) there is no deadline.
    const deadline = invocationDeadline(context);
    const deliveries = Promise.all(
      tasks.map(async (t) => {
        try {
          await dispatch(t.envelope, t.channel, { seq: 0, deadline }, deps);
        } catch (err) {
          // The retry or dead-letter queue failed: SQS redelivers the record, and
          // its delivery records skip the channels already done.
          failed.add(t.record.messageId);
          log.error("delivery could not be queued", {
            messageId: t.record.messageId,
            team: t.envelope.team_id,
            channel: t.channel.name,
            error: errorCode(err),
          });
          deps.metric("RouterFailure", { stage: "queue" }, 1, { messageId: t.record.messageId });
        }
      }),
    );
    await Promise.all([deliveries, keepLastAlerts(alerts, deadline)]);
    return { batchItemFailures: [...failed].map((itemIdentifier) => ({ itemIdentifier })) };
  };
}
