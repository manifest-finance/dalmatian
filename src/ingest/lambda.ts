// The alert ingest's Lambda entry point (infra/lambda.tf, module "ingest"), behind the HTTP API
// route POST /internal/alerts (infra/api_gateway.tf). Bundled to dist/ingest/index.mjs by
// scripts/build.ts.
//
// It puts the request body on the alert bus as one event's detail, exactly what the route's
// EventBridge-PutEvents service integration did before. That integration needed API Gateway to
// assume a role, and an HTTP API supplies neither aws:SourceAccount nor aws:SourceArn when it
// does, so the role's trust policy could not be tied to this API. A Lambda integration needs no
// role: API Gateway invokes the function under a resource-based permission scoped to this API's
// route, and the function's own execution role may only PutEvents on the bus.
//
// The route stays AWS_IAM, so only the engine task role's signed requests reach this function.
// The body is the alert envelope; the router validates it against
// lookout.alert.v1 (src/alerts/envelope.ts), so this function checks only what PutEvents needs:
// a JSON object. It never logs the body.
//
// Wiring, from the environment infra/lambda.tf sets:
//   LOOKOUT_ALERT_BUS_NAME  the alert bus
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { EventBridgeClient, PutEventsCommand } from "@aws-sdk/client-eventbridge";
import { jsonLogger, type Logger } from "../log.js";

/** What the router's bus rule matches (infra/bus.tf). */
export const ALERT_SOURCE = "lookout.engine";
export const ALERT_DETAIL_TYPE = "lookout.alert";

export interface IngestDeps {
  busName: string;
  client: Pick<EventBridgeClient, "send">;
  logger?: Logger;
}

type Handler = (event: APIGatewayProxyEventV2) => Promise<APIGatewayProxyStructuredResultV2>;

const reply = (statusCode: number, body: Record<string, unknown>): APIGatewayProxyStructuredResultV2 => ({
  statusCode,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/**
 * 200 once the event is on the bus; 400 for a body that is not a JSON object, which PutEvents
 * would refuse. A failed PutEvents, refused entry included, throws: API Gateway answers with a
 * 5xx for the function error, the notify script reports the failure, and the function's Errors
 * metric feeds its alarm.
 */
export function createIngestHandler({ busName, client, logger = jsonLogger }: IngestDeps): Handler {
  return async (event) => {
    const requestId = event.requestContext?.requestId;
    const raw = event.body ?? "";
    const body = event.isBase64Encoded ? Buffer.from(raw, "base64").toString("utf8") : raw;

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = undefined;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      logger.info("alert ingest refused a body that is not a JSON object", { requestId });
      return reply(400, { message: "the body must be a JSON object" });
    }

    const out = await client.send(
      new PutEventsCommand({
        Entries: [{ EventBusName: busName, Source: ALERT_SOURCE, DetailType: ALERT_DETAIL_TYPE, Detail: body }],
      }),
    );
    const entry = out.Entries?.[0];
    if ((out.FailedEntryCount ?? 0) > 0 || !entry?.EventId) {
      logger.error("alert ingest: PutEvents refused the event", {
        requestId,
        errorCode: entry?.ErrorCode,
        errorMessage: entry?.ErrorMessage,
      });
      throw new Error(`PutEvents refused the alert event (${entry?.ErrorCode ?? "no event id"})`);
    }
    logger.info("alert ingested", { requestId, eventId: entry.EventId });
    return reply(200, { eventId: entry.EventId });
  };
}

let cached: Handler | undefined;

export const handler: Handler = async (event) => {
  if (!cached) {
    const busName = process.env.LOOKOUT_ALERT_BUS_NAME;
    if (!busName) throw new Error("LOOKOUT_ALERT_BUS_NAME is not set");
    // Two attempts of at most 1.5s each, plus the standard retry's first backoff (well under a
    // second), fit the function's 4s timeout (infra/lambda.tf), which sits inside the notify
    // script's 5s wait for the answer. throwOnRequestTimeout makes the 1.5s a deadline: without
    // it the handler only logs a warning and a stalled attempt can use the whole budget.
    cached = createIngestHandler({
      busName,
      client: new EventBridgeClient({
        maxAttempts: 2,
        requestHandler: { requestTimeout: 1500, throwOnRequestTimeout: true },
      }),
    });
  }
  return cached(event);
};
