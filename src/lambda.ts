// Lambda entry point behind an API Gateway HTTP API (payload format 2.0).
// The app and its stores are built once per container, on the first request.
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import type { ApiRequest, ApiResponse } from "./app.js";
import { buildApp, loadConfig } from "./config.js";
import { resolveSecretKey, ssmParameterReader } from "./secrets/parameter.js";

let app: ((req: ApiRequest) => Promise<ApiResponse>) | undefined;

/** The deployed configuration: no local allowances, so LOOKOUT_OAUTH_ISSUER must be https. */
export const loadLambdaConfig = (env: Record<string, string | undefined>) => loadConfig(env);

export function toApiRequest(event: APIGatewayProxyEventV2): ApiRequest {
  const headers: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(event.headers ?? {})) headers[k.toLowerCase()] = v;
  // Payload 2.0 moves the Cookie header into its own field.
  if (event.cookies?.length) headers.cookie = event.cookies.join("; ");
  // An HTTP API passes a text body (application/json among them) as the string it received and base64-encodes any
  // other; either way the bytes are recovered exactly, which the Stripe webhook's signature check depends on.
  const rawBody =
    event.body === undefined ? undefined : Buffer.from(event.body, event.isBase64Encoded ? "base64" : "utf8");
  const body = rawBody?.toString("utf8");
  return {
    method: event.requestContext.http.method,
    // rawPath keeps percent-encoding, as the node:http adapter does.
    path: event.rawPath,
    query: new URLSearchParams(event.rawQueryString ?? ""),
    headers,
    body: body || undefined,
    ...(rawBody && rawBody.length ? { rawBody } : {}),
    ...(event.requestContext.http.sourceIp ? { sourceIp: event.requestContext.http.sourceIp } : {}),
    ...(event.requestContext.requestId ? { requestId: event.requestContext.requestId } : {}),
  };
}

/** Payload 2.0 takes a response's cookies in their own field. */
export function toLambdaResult(res: ApiResponse): APIGatewayProxyStructuredResultV2 {
  const { "set-cookie": cookie, ...headers } = res.headers;
  return { statusCode: res.status, headers, ...(cookie ? { cookies: [cookie] } : {}), body: res.body ?? "" };
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  app ??= buildApp(loadLambdaConfig(await resolveSecretKey(process.env, ssmParameterReader())));
  return toLambdaResult(await app(toApiRequest(event)));
}
