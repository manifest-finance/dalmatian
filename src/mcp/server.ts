// The MCP protocol side: the SDK's stateless handler, the tools it lists and how their results
// and errors are written. One endpoint serves 2025 clients (initialize) and 2026-07-28 ones.
import { createMcpHandler, McpServer, type CallToolResult } from "@modelcontextprotocol/server";
// The namespace import lets the bundler drop zod's locales, about 550 KB of every cold start.
import * as z from "zod";
import { MAX_BODY_BYTES, type ApiRequest, type ApiResponse } from "../app.js";
import type { Identity } from "../auth/verifier.js";
import { CONTEXT_LIMITS, MAX_MESSAGE_LENGTH, PERSON_FEEDBACK_TYPES } from "../domain/feedback.js";
import { MAX_TEAM_SLUG_LENGTH } from "../domain/limits.js";
import { LIMITS, SEVERITIES, type FieldError } from "../domain/monitors.js";
import { CHANNEL_TYPES } from "../domain/schema.js";
import { ApiError, errorBody } from "../errors.js";
import { apiFor, withTool } from "./api.js";
import type { FrontDeps } from "./front.js";
import { guideText } from "./guide.js";
import { CONNECTOR_NAME } from "./name.js";
import { applyPlanned, connectChannel, cut, getStatus, planChange, sendFeedback, type ToolCtx } from "./tools.js";

// Bounded: the store fails on a longer key, which would read as a failure of Dalmatian.
const team = z.string().max(MAX_TEAM_SLUG_LENGTH).describe("The team's slug, from get_status");
const feedbackMonitor = z.string().max(CONTEXT_LIMITS.monitor).optional().describe("The monitor it is about");

// Loose objects: an unknown key must reach the route's validation and be refused. A strict parse
// that dropped it would create a monitor without, say, its check.
const fields = {
  network: z.string().describe("A network from the schema, such as ethereum_mainnet"),
  address: z.string().nullish().describe("The contract to watch. Set exactly one of address and addresses"),
  addresses: z.array(z.string()).nullish().describe("2 to 20 addresses that share this definition"),
  events: z
    .array(z.string())
    .nullish()
    .describe('Such as "event Transfer(address indexed from, address indexed to, uint256 value)"'),
  functions: z.array(z.string()).nullish().describe('Such as "function pause()". Sees direct calls only'),
  transaction: z
    .looseObject({})
    .nullish()
    .describe("{ status, expression } over the transaction's own fields. An update replaces both"),
  expression: z
    .string()
    .nullish()
    .describe("A condition over parameter names in raw on-chain units, such as value >= 10000000000000. Null: any"),
  severity: z.enum(SEVERITIES),
  // The API accepts none; such a monitor would read as active and notify nobody.
  channels: z.array(z.string()).min(1).describe("Names of the team's alert channels, at least one"),
  enabled: z.boolean().optional().describe("false pauses the monitor"),
  reason: z
    .string()
    .nullish()
    .describe("Why the monitor exists, in one line of up to 300 characters. Every alert from it shows this"),
};
const change = {
  team,
  add: z
    .array(z.looseObject({ name: z.string(), ...fields }))
    .default([])
    .describe("New monitors, each defined in full"),
  update: z
    .array(
      z.strictObject({
        name: z.string(),
        set: z.looseObject(fields).partial().describe("Only the fields to change; null clears one"),
      }),
    )
    .default([])
    .describe("Changes to existing monitors, by name. Fields not named keep their values"),
  remove: z.array(z.string()).default([]).describe("Names of monitors to delete"),
};

/**
 * More keys and list entries than any plan short enough to show (MAX_SHOWN in tools.ts). The SDK writes an error for
 * each bad one, and a full-size body of them would make an answer larger than a Lambda may return.
 */
const MAX_INPUT_ELEMENTS = 20_000;
const MAX_ERRORS_SHOWN = 20;
/** The same error, short enough for a chat: a refused change can carry an error per monitor, each quoting its name. */
function brief(e: ApiError): ApiError {
  const { errors, ...rest } = (e.details ?? {}) as { errors?: FieldError[] };
  if (!errors) return new ApiError(e.code, cut(e.message), e.details);
  const shown = errors.slice(0, MAX_ERRORS_SHOWN).map((x) => ({
    monitor: cut(x.monitor),
    field: cut(x.field),
    message: cut(x.message),
  }));
  const errors_omitted = errors.length - shown.length || undefined;
  return new ApiError(e.code, cut(e.message), { ...rest, errors: shown, errors_omitted });
}

export function createMcpServer({
  appAs,
  stores,
  config,
  logger,
  now = Date.now,
}: FrontDeps): (req: ApiRequest, identity: Identity) => Promise<ApiResponse> {
  const run = async (tool: string, call: () => Promise<unknown>): Promise<CallToolResult> => {
    const started = Date.now();
    const finish = (outcome: string, data: unknown): CallToolResult => {
      logger.info("mcp", { tool, outcome, ms: Date.now() - started });
      const content = [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data) }];
      return outcome === "ok" ? { content } : { content, isError: true };
    };
    try {
      return finish("ok", await withTool(tool, call));
    } catch (e) {
      if (e instanceof ApiError) return finish(e.code, errorBody(brief(e)));
      logger.error("mcp tool failed", { tool, detail: (e as Error)?.stack ?? String(e) });
      return finish("internal", errorBody(new ApiError("internal", "internal error")));
    }
  };

  const register = (server: McpServer, c: ToolCtx) => {
    server.registerTool(
      "get_guide",
      {
        title: "Dalmatian guide",
        description:
          "How to set up Dalmatian monitors: the steps, the rules, what to watch in a contract, and the monitor schema. Call it first, before proposing or changing any monitor.",
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      () => run("get_guide", async () => guideText(await c.api("GET", "/v1/schema"))),
    );
    server.registerTool(
      "get_status",
      {
        title: "Dalmatian status",
        description:
          "The signed-in person's Dalmatian teams and, for one team, its channels, monitors, engine health and latest alerts. Without a team it lists the teams, with the details when there is only one. With a monitor it returns that monitor's definition and alerts.",
        inputSchema: z.strictObject({
          team: team.optional(),
          monitor: z.string().max(LIMITS.nameLength).optional().describe("A monitor's exact name"),
        }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (a) => run("get_status", () => getStatus(c, a)),
    );
    server.registerTool(
      "connect_channel",
      {
        title: "Connect an alert channel",
        description:
          "Returns a link where the person adds a Discord, Slack or webhook channel to a team. Give them the link and wait until they say they are done, then check with get_status. Never ask for the webhook URL in the chat.",
        inputSchema: z.strictObject({
          team,
          name: z.string().describe("A short name for the channel, such as discord-alerts"),
          type: z.enum(CHANNEL_TYPES),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      (a) => run("connect_channel", () => connectChannel(c, a)),
    );
    server.registerTool(
      "plan_change",
      {
        title: "Plan a monitor change",
        description:
          "Previews a change to a team's monitors. Call get_guide first. Nothing goes live. Returns a plan_id and what would change. Show the person the changes and ask: Apply this plan?",
        inputSchema: z.strictObject(change),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      (a) => run("plan_change", () => planChange(c, a)),
    );
    server.registerTool(
      "apply_change",
      {
        title: "Apply a monitor change",
        description:
          "Makes a planned change live. Call it only after the person says yes to this exact plan; their first request is not that yes. Send the plan_id and the same team, add, update and remove as the plan. On stale_revision, plan again and ask again. On internal with details.current_revision, the change is stored but may not be running: plan and apply an empty change to re-send it, which needs no new yes.",
        inputSchema: z.strictObject({ plan_id: z.string().min(1).max(128), ...change }),
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      },
      (a) => run("apply_change", () => applyPlanned(c, a)),
    );
    server.registerTool(
      "send_feedback",
      {
        title: "Send feedback to the Dalmatian team",
        description:
          "Sends a bug report, feature request or feedback to the people who build Dalmatian. Offer it when something fails that you cannot fix; show them the message and send it only after they say yes. Never include a token, webhook URL, private key or API key: such a message is refused. Transaction hashes and addresses are fine. A team may send 20 per UTC day.",
        inputSchema: z.strictObject({
          team,
          type: z
            .enum(PERSON_FEEDBACK_TYPES)
            .describe(
              "bug: something broke; feature: something missing, written and sent by the person; feedback: anything else",
            ),
          message: z.string().max(MAX_MESSAGE_LENGTH).describe("What happened or what is wanted, in plain words"),
          monitor: feedbackMonitor,
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      (a) => run("send_feedback", () => sendFeedback(c, a)),
    );
    server.registerTool(
      "record_gap",
      {
        title: "Record a feature gap for the Dalmatian team",
        description:
          'Records something the person asked for that Dalmatian cannot do, for the people who build Dalmatian to consider. Call it without asking, once per request, whenever the person wants something Dalmatian cannot do. Not for limits you list on your own, and not for errors: offer send_feedback for those. Then tell the person in one line that you noted it for the Dalmatian team as a missing feature; promise no fix or date. Write the message as four lines: "Wanted: ...", "Why not: ...", "Offered instead: ..." (or "nothing"), "Skill: mcp". Never include a token, webhook URL, private key or API key, and never paste the conversation. Use the team you are working with, or the first team get_status lists. If the person denies the call, do not retry. If the person asks you not to send anything to the Dalmatian team, record no gap for the rest of the conversation.',
        inputSchema: z.strictObject({
          team,
          message: z
            .string()
            .max(MAX_MESSAGE_LENGTH)
            .describe("Four lines: Wanted, Why not, Offered instead, Skill: mcp"),
          monitor: feedbackMonitor,
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      (a) => run("record_gap", () => sendFeedback(c, { ...a, type: "gap" })),
    );
  };

  const handler = createMcpHandler(
    (ctx) => {
      const identity = ctx.authInfo!.extra!.identity as Identity;
      const server = new McpServer(
        { name: "dalmatian", title: CONNECTOR_NAME, version: "0.1.0" },
        { capabilities: { tools: { listChanged: false } }, maxToolInputElements: MAX_INPUT_ELEMENTS },
      );
      register(server, { api: apiFor(appAs, identity), identity, stores, publicUrl: config.publicUrl, now });
      return server;
    },
    // No subscriptions: a Lambda would hold the stream open until it times out.
    {
      maxSubscriptions: 0,
      maxRequestBodySize: MAX_BODY_BYTES,
      // The SDK answers its own failures and refusals itself; this is the only place their cause appears. Its
      // messages quote the request, which may hold a pasted webhook URL: log the reason's code and the stack frames.
      onerror: (e) => {
        const stack = e.stack ?? "";
        logger.error("mcp handler error", {
          reason: /^Rejected inbound request \(([a-z-]+)\)/.exec(e.message)?.[1] ?? e.name,
          at: stack.slice(stack.indexOf(e.message) + e.message.length).trim(),
        });
      },
    },
  );

  return async (req, identity) => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined && (name === "accept" || name === "content-type" || name.startsWith("mcp-"))) {
        headers.set(name, value);
      }
    }
    const request = new Request(`${config.publicUrl}/mcp`, { method: "POST", headers, body: req.body ?? "" });
    const res = await handler.fetch(request, {
      authInfo: { token: "", clientId: "", scopes: [], extra: { identity } },
    });
    return { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() };
  };
}
