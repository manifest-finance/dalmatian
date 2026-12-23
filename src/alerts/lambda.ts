// The router's Lambda entry point (infra/lambda.tf, module "router"), behind the delivery queue.
// Bundled to dist/router/index.mjs by scripts/build.ts.
//
// One queue carries two kinds of record: EventBridge events from the alert bus (router.ts) and
// the router's own delayed retry jobs, `lookout.delivery.v1` (retry-handler.ts), which infra
// sends back to the same queue (infra/queues.tf, delivery). Each record goes to the handler for
// its kind, and their partial-batch failures are merged.
//
// Wiring, all from the environment infra/lambda.tf sets:
//   LOOKOUT_DELIVERIES_TABLE   router state (state.ts DynamoRouterState)
//   LOOKOUT_ALERTS_TABLE       alert history, through the control plane's own AlertStore
//   LOOKOUT_TEAMS_TABLE        channel lookup at delivery time (TeamStore.monitorRoutes)
//   LOOKOUT_DELIVERY_QUEUE_URL retry jobs, with SQS DelaySeconds
//   LOOKOUT_KMS_KEY_ID         the channel-secrets key the API encrypts under (secrets/kms.ts)
//
// Dead letters have no queue of their own yet: each is written as an error log line with the
// whole letter (it carries no secret and no destination response text, retry.ts) and counted
// by the DeliveryDeadLettered metric dispatch.ts emits. The delivery-gave-up alarm (infra/alarms.tf)
// reads dispatch.ts's own dead-letter line, not this one.
import type { Context, SQSBatchResponse, SQSEvent, SQSRecord } from "aws-lambda";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { jsonLogger, type Logger } from "../log.js";
import { KmsCipher } from "../secrets/kms.js";
import { documentClient, DynamoAlertStore, DynamoTeamStore } from "../store/dynamo.js";
import { TeamStoreChannelSource } from "./channels.js";
import type { DispatchDeps } from "./dispatch.js";
import { DestinationLanes } from "./lanes.js";
import { emfMetric } from "./metrics.js";
import {
  LogOpsAlarm,
  MAX_DELAY_S,
  type DeadLetter,
  type DeadLetterQueue,
  type DeliveryJob,
  type RetryQueue,
} from "./retry.js";
import { createRetryHandler } from "./retry-handler.js";
import { createRouter } from "./router.js";
import { DiscordClient } from "./sinks/discord.js";
import { SlackClient } from "./sinks/slack.js";
import { WebhookClient } from "./sinks/webhook.js";
import { DynamoRouterState } from "./state.js";

type BatchHandler = (event: SQSEvent, context?: Pick<Context, "getRemainingTimeInMillis">) => Promise<SQSBatchResponse>;

/** Retry jobs go back to the delivery queue, delayed (SQS caps DelaySeconds at 900). */
export class SqsRetryQueue implements RetryQueue {
  constructor(
    private readonly queueUrl: string,
    private readonly client: Pick<SQSClient, "send"> = new SQSClient({}),
  ) {}

  async send(job: DeliveryJob, delaySeconds: number): Promise<void> {
    const delay = Math.min(MAX_DELAY_S, Math.max(0, Math.ceil(Number.isFinite(delaySeconds) ? delaySeconds : 0)));
    await this.client.send(
      new SendMessageCommand({ QueueUrl: this.queueUrl, MessageBody: JSON.stringify(job), DelaySeconds: delay }),
    );
  }
}

/** Dead letters as error log lines; see the header. */
export class LogDeadLetterQueue implements DeadLetterQueue {
  constructor(private readonly logger: Logger) {}

  async send(letter: DeadLetter): Promise<void> {
    this.logger.error("delivery dead-lettered", {
      letter_id: letter.letter_id,
      reason: letter.reason,
      team: letter.job.envelope.team_id,
      monitor: letter.job.envelope.monitor,
      channel: letter.job.channel,
      alert_id: letter.job.alert_id,
      last_error: letter.job.last_error,
      letter,
    });
  }
}

/** True when the record is one of the router's own retry jobs rather than a bus event. */
export function isDeliveryJob(record: Pick<SQSRecord, "body">): boolean {
  try {
    const v = JSON.parse(record.body) as { schema?: unknown } | null;
    return typeof v === "object" && v !== null && v.schema === "lookout.delivery.v1";
  } catch {
    return false;
  }
}

/** Splits a batch between the router and the retry handler and merges their failures. */
export function createDeliveryQueueHandler(router: BatchHandler, retry: BatchHandler): BatchHandler {
  return async (event, context) => {
    const jobs = event.Records.filter(isDeliveryJob);
    const alerts = event.Records.filter((r) => !isDeliveryJob(r));
    const none: SQSBatchResponse = { batchItemFailures: [] };
    const [a, j] = await Promise.all([
      alerts.length ? router({ Records: alerts }, context) : none,
      jobs.length ? retry({ Records: jobs }, context) : none,
    ]);
    return { batchItemFailures: [...a.batchItemFailures, ...j.batchItemFailures] };
  };
}

const REQUIRED = [
  "LOOKOUT_TEAMS_TABLE",
  "LOOKOUT_ALERTS_TABLE",
  "LOOKOUT_DELIVERIES_TABLE",
  "LOOKOUT_DELIVERY_QUEUE_URL",
  "LOOKOUT_KMS_KEY_ID",
] as const;

export function routerConfig(env: Record<string, string | undefined>): Record<(typeof REQUIRED)[number], string> {
  const missing = REQUIRED.filter((k) => !env[k]);
  if (missing.length) throw new Error(`missing configuration: ${missing.join(", ")}`);
  return Object.fromEntries(REQUIRED.map((k) => [k, env[k]!])) as Record<(typeof REQUIRED)[number], string>;
}

/** The deployed handler, from configuration. */
export function buildDeliveryQueueHandler(env: Record<string, string | undefined>): BatchHandler {
  const c = routerConfig(env);
  const db = documentClient();
  const logger = jsonLogger;
  const shared: DispatchDeps = {
    state: new DynamoRouterState(db, c.LOOKOUT_DELIVERIES_TABLE),
    cipher: new KmsCipher(c.LOOKOUT_KMS_KEY_ID),
    sinks: { discord: new DiscordClient(), slack: new SlackClient(), webhook: new WebhookClient() },
    lanes: new DestinationLanes(),
    retry: new SqsRetryQueue(c.LOOKOUT_DELIVERY_QUEUE_URL),
    deadLetters: new LogDeadLetterQueue(logger),
    opsAlarm: new LogOpsAlarm(logger, emfMetric),
    logger,
    metric: emfMetric,
  };
  const channels = new TeamStoreChannelSource(new DynamoTeamStore(db, c.LOOKOUT_TEAMS_TABLE));
  return createDeliveryQueueHandler(
    createRouter({ ...shared, history: new DynamoAlertStore(db, c.LOOKOUT_ALERTS_TABLE), channels }),
    createRetryHandler({ ...shared, channels }),
  );
}

let built: BatchHandler | undefined;

export async function handler(event: SQSEvent, context?: Context): Promise<SQSBatchResponse> {
  built ??= buildDeliveryQueueHandler(process.env);
  return built(event, context);
}
