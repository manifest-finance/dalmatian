// The router's Lambda entry point (src/alerts/lambda.ts): one delivery queue, two record kinds.
import assert from "node:assert/strict";
import { SendMessageCommand } from "@aws-sdk/client-sqs";
import type { SQSEvent } from "aws-lambda";
import {
  createDeliveryQueueHandler,
  isDeliveryJob,
  LogDeadLetterQueue,
  routerConfig,
  SqsRetryQueue,
} from "../../src/alerts/lambda.js";
import type { DeadLetter, DeliveryJob } from "../../src/alerts/retry.js";
import { alertId } from "../../src/alerts/types.js";
import type { Logger } from "../../src/log.js";
import { alert, sqsEvent } from "./support.js";

const e = alert();
const job: DeliveryJob = {
  schema: "lookout.delivery.v1",
  job_id: `${alertId(e)}:ops:1`,
  alert_id: alertId(e),
  envelope: e,
  channel: "ops",
  seq: 1,
  attempt: 1,
  first_failed_at: "2026-12-01T12:00:01.000Z",
  last_error: "http_503",
};

describe("router Lambda", () => {
  it("tells the router's retry jobs from bus events", () => {
    assert.equal(isDeliveryJob({ body: JSON.stringify(job) }), true);
    assert.equal(isDeliveryJob(sqsEvent(e).Records[0]), false);
    assert.equal(isDeliveryJob({ body: "not json" }), false);
    assert.equal(isDeliveryJob({ body: "null" }), false);
  });

  it("sends bus events to the router and jobs to the retry handler, and merges their failures", async () => {
    const bus = sqsEvent(e, alert({ log_index: 1 }));
    const records: SQSEvent["Records"] = [
      bus.Records[0],
      { messageId: "job-1", body: JSON.stringify(job) } as SQSEvent["Records"][0],
      bus.Records[1],
    ];
    const seen: Record<string, string[]> = { router: [], retry: [] };
    const remaining: number[] = [];
    const h = createDeliveryQueueHandler(
      async (ev, ctx) => {
        seen.router.push(...ev.Records.map((r) => r.messageId));
        remaining.push(ctx!.getRemainingTimeInMillis());
        return { batchItemFailures: [{ itemIdentifier: ev.Records[1].messageId }] };
      },
      async (ev) => {
        seen.retry.push(...ev.Records.map((r) => r.messageId));
        return { batchItemFailures: [{ itemIdentifier: "job-1" }] };
      },
    );
    const out = await h({ Records: records }, { getRemainingTimeInMillis: () => 25_000 });
    assert.deepEqual(seen, { router: [bus.Records[0].messageId, bus.Records[1].messageId], retry: ["job-1"] });
    assert.deepEqual(remaining, [25_000], "the Lambda context reaches the handlers for their deadline");
    assert.deepEqual(
      out.batchItemFailures.map((f) => f.itemIdentifier),
      [bus.Records[1].messageId, "job-1"],
    );
  });

  it("does not call a handler with no records", async () => {
    const h = createDeliveryQueueHandler(
      async () => assert.fail("router called"),
      async () => ({ batchItemFailures: [] }),
    );
    assert.deepEqual(await h({ Records: [{ messageId: "j", body: JSON.stringify(job) } as never] }), {
      batchItemFailures: [],
    });
  });

  it("sends a retry job to the delivery queue with a delay SQS accepts", async () => {
    const inputs: any[] = [];
    const client = {
      send: async (cmd: unknown) => {
        assert.ok(cmd instanceof SendMessageCommand);
        inputs.push(cmd.input);
        return {};
      },
    };
    const q = new SqsRetryQueue("https://sqs.example/1/lookout-staging-delivery", client as never);
    await q.send(job, 30);
    await q.send(job, 4000);
    await q.send(job, 1.2);
    await q.send(job, -5);
    assert.deepEqual(
      inputs.map((i) => i.DelaySeconds),
      [30, 900, 2, 0],
    );
    assert.equal(inputs[0].QueueUrl, "https://sqs.example/1/lookout-staging-delivery");
    assert.deepEqual(JSON.parse(inputs[0].MessageBody), job);
    assert.equal(isDeliveryJob({ body: inputs[0].MessageBody }), true, "the job comes back to the retry handler");
  });

  it("writes a dead letter as an error log line naming the delivery", async () => {
    const lines: { msg: string; fields?: Record<string, unknown> }[] = [];
    const logger: Logger = { info: () => {}, error: (msg, fields) => lines.push({ msg, fields }) };
    const letter: DeadLetter = {
      schema: "lookout.dead-letter.v1",
      letter_id: `${job.alert_id}:ops`,
      reason: "rejected",
      job,
      failed_at: "2026-12-01T12:01:00.000Z",
    };
    await new LogDeadLetterQueue(logger).send(letter);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].msg, "delivery dead-lettered");
    assert.equal(lines[0].fields?.team, "acme");
    assert.equal(lines[0].fields?.channel, "ops");
    assert.equal(lines[0].fields?.reason, "rejected");
    assert.deepEqual(lines[0].fields?.letter, letter);
  });

  it("needs every table, the delivery queue and the channel-secrets key", () => {
    assert.throws(
      () => routerConfig({ LOOKOUT_TEAMS_TABLE: "t", LOOKOUT_ALERTS_TABLE: "a" }),
      /LOOKOUT_DELIVERIES_TABLE, LOOKOUT_DELIVERY_QUEUE_URL, LOOKOUT_KMS_KEY_ID/,
    );
  });
});
