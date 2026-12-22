import assert from "node:assert/strict";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { PutEventsCommand, type PutEventsCommandOutput } from "@aws-sdk/client-eventbridge";
import { createIngestHandler } from "../../src/ingest/lambda.js";
import type { Logger } from "../../src/log.js";

const envelope = JSON.stringify({ schema: "lookout.alert.v1", team: "e2e", monitor: "m" });

const event = (body: string | undefined, isBase64Encoded = false) =>
  ({ body, isBase64Encoded, requestContext: { requestId: "req-1" } }) as unknown as APIGatewayProxyEventV2;

function fakeClient(output: Partial<PutEventsCommandOutput> | Error) {
  const sent: PutEventsCommand[] = [];
  return {
    sent,
    client: {
      send: async (command: PutEventsCommand) => {
        sent.push(command);
        if (output instanceof Error) throw output;
        return output;
      },
    } as never,
  };
}

function recordingLogger() {
  const lines: string[] = [];
  const logger: Logger = {
    info: (msg, fields) => lines.push(JSON.stringify({ msg, ...fields })),
    error: (msg, fields) => lines.push(JSON.stringify({ msg, ...fields })),
  };
  return { lines, logger };
}

describe("alert ingest Lambda", () => {
  it("puts the body on the alert bus unchanged, as the router's rule expects", async () => {
    const { sent, client } = fakeClient({ FailedEntryCount: 0, Entries: [{ EventId: "ev-1" }] });
    const res = await createIngestHandler({ busName: "lookout-staging-alerts", client })(event(envelope));
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body as string), { eventId: "ev-1" });
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].input.Entries, [
      {
        EventBusName: "lookout-staging-alerts",
        Source: "lookout.engine",
        DetailType: "lookout.alert",
        Detail: envelope,
      },
    ]);
  });

  it("decodes a base64 body before sending it", async () => {
    const { sent, client } = fakeClient({ FailedEntryCount: 0, Entries: [{ EventId: "ev-2" }] });
    const res = await createIngestHandler({ busName: "bus", client })(
      event(Buffer.from(envelope).toString("base64"), true),
    );
    assert.equal(res.statusCode, 200);
    assert.equal(sent[0].input.Entries?.[0].Detail, envelope);
  });

  it("refuses a body that is not a JSON object, without calling PutEvents", async () => {
    for (const body of [undefined, "", "not json", "null", "[1]", '"text"', "7"]) {
      const { sent, client } = fakeClient({ FailedEntryCount: 0, Entries: [{ EventId: "x" }] });
      const res = await createIngestHandler({ busName: "bus", client, logger: recordingLogger().logger })(event(body));
      assert.equal(res.statusCode, 400, String(body));
      assert.equal(sent.length, 0, String(body));
    }
  });

  it("throws when PutEvents refuses the entry, so the gateway answers a 5xx and the alarm counts it", async () => {
    const { lines, logger } = recordingLogger();
    const { client } = fakeClient({
      FailedEntryCount: 1,
      Entries: [{ ErrorCode: "InternalFailure", ErrorMessage: "try again" }],
    });
    await assert.rejects(createIngestHandler({ busName: "bus", client, logger })(event(envelope)), /InternalFailure/);
    assert.ok(lines.some((l) => l.includes("InternalFailure")));
  });

  it("throws when PutEvents itself fails", async () => {
    const { client } = fakeClient(new Error("AccessDeniedException"));
    await assert.rejects(
      createIngestHandler({ busName: "bus", client, logger: recordingLogger().logger })(event(envelope)),
      /AccessDeniedException/,
    );
  });

  it("never logs the body", async () => {
    const secretish = JSON.stringify({ schema: "lookout.alert.v1", marker: "body-marker-7f3a" });
    for (const output of [
      { FailedEntryCount: 0, Entries: [{ EventId: "ev-3" }] },
      { FailedEntryCount: 1, Entries: [{ ErrorCode: "InternalFailure" }] },
    ]) {
      const { lines, logger } = recordingLogger();
      const { client } = fakeClient(output);
      await createIngestHandler({ busName: "bus", client, logger })(event(secretish)).catch(() => undefined);
      assert.ok(lines.length > 0);
      assert.ok(!lines.some((l) => l.includes("body-marker-7f3a")), lines.join("\n"));
    }
  });
});
