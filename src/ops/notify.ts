// The ops notifier: a Lambda subscribed to the ops alarm topic that posts each CloudWatch alarm
// notification to the #alerts Discord channel. Bundled to dist/ops-notify/index.mjs by scripts/build.ts;
// infra/alarms.tf deploys it and subscribes it when ops_discord_enabled is set.
//
// One message per notification: the alarm's name, its new state, its description (what broke and what to do
// first, written in infra/), CloudWatch's reason, and links to the alarm and the dashboard. Email stays
// subscribed to the same topic, so a broken notifier or webhook still reaches someone. This function's own
// error alarm publishes to a separate email-only topic it is not subscribed to, so it never handles the
// notification about itself.
//
// The webhook URL is the credential: it is read from its SSM SecureString on first use and never logged.
// Only a value that is a Discord webhook URL is kept; anything else (the "unset" placeholder the parameter
// is created with) fails this invocation and is read again on the next one, so writing the real URL takes
// effect without waiting for the execution environment to be replaced. A failed post or read throws, so the
// Errors metric counts it; infra/alarms.tf bounds Lambda's asynchronous retries to one.
//
// Wiring, from the environment infra/alarms.tf sets:
//   LOOKOUT_OPS_WEBHOOK_PARAMETER   the SecureString holding the #alerts webhook URL
//   LOOKOUT_DASHBOARD_URL           the ops dashboard's console URL (optional)
import type { SNSEvent } from "aws-lambda";
import { DiscordClient, type DiscordMessage } from "../alerts/sinks/discord.js";
import { destinationProblem } from "../alerts/sinks/destination.js";
import { jsonLogger, type Logger } from "../log.js";
import { lazy, ssmParameterReader, type ParameterReader } from "../secrets/parameter.js";

/** The fields of a CloudWatch alarm notification the message uses. */
export interface AlarmNotification {
  AlarmName: string;
  AlarmDescription?: string | null;
  NewStateValue: string;
  OldStateValue?: string;
  NewStateReason?: string;
  StateChangeTime?: string;
  Region?: string;
  AlarmArn?: string;
}

const COLORS: Record<string, number> = { ALARM: 0xd93025, OK: 0x188038, INSUFFICIENT_DATA: 0x9aa0a6 };
const clip = (s: string, n: number) => (s.length <= n ? s : s.slice(0, n - 1) + "…");

/** Parses an SNS message body as a CloudWatch alarm notification, or null when it is not one. */
export function parseAlarm(message: string): AlarmNotification | null {
  try {
    const m = JSON.parse(message) as Partial<AlarmNotification>;
    if (typeof m.AlarmName !== "string" || typeof m.NewStateValue !== "string") return null;
    return m as AlarmNotification;
  } catch {
    return null;
  }
}

/** The console link of an alarm, from its ARN's region, or from the notification's own region name. */
export function alarmUrl(a: AlarmNotification): string | undefined {
  const region = a.AlarmArn?.split(":")[3];
  if (!region) return undefined;
  return `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${region}#alarmsV2:alarm/${encodeURIComponent(a.AlarmName)}`;
}

export function renderAlarm(a: AlarmNotification, dashboardUrl?: string): DiscordMessage {
  const state = a.NewStateValue;
  const verb = state === "ALARM" ? "🔴 ALARM" : state === "OK" ? "🟢 OK" : `⚪ ${state}`;
  const fields: { name: string; value: string; inline?: boolean }[] = [];
  if (a.NewStateReason) fields.push({ name: "Reason", value: clip(a.NewStateReason, 1000) });
  const links = [alarmUrl(a) && `[Alarm](${alarmUrl(a)})`, dashboardUrl && `[Dashboard](${dashboardUrl})`].filter(
    Boolean,
  );
  if (links.length) fields.push({ name: "Links", value: links.join(" · ") });
  return {
    content: "",
    embeds: [
      {
        title: clip(`${verb}: ${a.AlarmName}`, 256),
        ...(a.AlarmDescription ? { description: clip(a.AlarmDescription, 2000) } : {}),
        color: COLORS[state] ?? COLORS.INSUFFICIENT_DATA,
        fields,
        ...(a.StateChangeTime && !Number.isNaN(Date.parse(a.StateChangeTime))
          ? { timestamp: new Date(a.StateChangeTime).toISOString() }
          : {}),
      },
    ],
    allowed_mentions: { parse: [] },
  };
}

export interface NotifyDeps {
  webhook: () => Promise<string>;
  discord: Pick<DiscordClient, "post">;
  dashboardUrl?: string;
  logger?: Logger;
}

export function createNotifyHandler(deps: NotifyDeps) {
  const log = deps.logger ?? jsonLogger;
  return async (event: SNSEvent): Promise<void> => {
    for (const record of event.Records ?? []) {
      const alarm = parseAlarm(record.Sns?.Message ?? "");
      if (!alarm) {
        // Not an alarm (a subscription test, say): nothing a reader could act on. The body is not logged.
        log.info("ops notification ignored: not a CloudWatch alarm", { component: "ops-notify" });
        continue;
      }
      await deps.discord.post(await deps.webhook(), renderAlarm(alarm, deps.dashboardUrl));
      log.info("ops alarm posted", { component: "ops-notify", alarm: alarm.AlarmName, state: alarm.NewStateValue });
    }
  };
}

export function notifyConfig(env: Record<string, string | undefined>) {
  if (!env.LOOKOUT_OPS_WEBHOOK_PARAMETER) throw new Error("missing configuration: LOOKOUT_OPS_WEBHOOK_PARAMETER");
  return { parameter: env.LOOKOUT_OPS_WEBHOOK_PARAMETER, dashboardUrl: env.LOOKOUT_DASHBOARD_URL || undefined };
}

/**
 * Reads the webhook parameter on first use and keeps it only when it holds a Discord webhook URL. A
 * placeholder or malformed value throws without quoting it and is not remembered, so the next
 * invocation reads the parameter again.
 */
export function webhookReader(read: ParameterReader, parameter: string): () => Promise<string> {
  return lazy(async () => {
    const url = await read(parameter);
    if (destinationProblem("discord", url)) {
      throw new Error(`ops webhook not configured: ${parameter} does not hold a Discord webhook URL`);
    } else {
      return url;
    }
  });
}

/**
 * Builds the Lambda entry point around a parameter reader. Lambda calls a handler as handler(event, context),
 * so the reader cannot be a second parameter of the handler itself: it would receive the context object.
 */
export function notifyHandler(
  read: ParameterReader,
  discord: Pick<DiscordClient, "post"> = new DiscordClient(),
  logger?: Logger,
): (event: SNSEvent) => Promise<void> {
  let notify: ((event: SNSEvent) => Promise<void>) | undefined;
  return async (event) => {
    if (!notify) {
      const c = notifyConfig(process.env);
      notify = createNotifyHandler({
        webhook: webhookReader(read, c.parameter),
        discord,
        dashboardUrl: c.dashboardUrl,
        ...(logger !== undefined ? { logger } : {}),
      });
    }
    return notify(event);
  };
}

export const handler = notifyHandler(ssmParameterReader());
