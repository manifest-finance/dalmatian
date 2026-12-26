// Messages per channel type. Severity is a label in the message, with no tier
// routing. The one mention is Dalmatian's own: the first post of a CRITICAL alert
// (a page) mentions @here; resolved, late and repeat messages mention nobody.
// On-chain text never pings: Discord allows only that @here (embeds never
// mention), and Slack text is escaped so `<!channel>` in a summary is inert.
//
// Folding and resolves, per channel type:
//
// | event                  | discord (editable)              | slack (append-only)                   | webhook (append-only)                 |
// | ---------------------- | ------------------------------- | ------------------------------------- | ------------------------------------- |
// | first alert of a burst | post; the burst keeps its id    | post                                  | POST event "alert", burst.count 1     |
// | repeat within window   | edit the burst message: count,  | post a repeat line referencing the    | POST event "alert" with burst.count   |
// |                        | latest alert                    | first, at counts 2, 4, 8, 16 ...      | and burst.first_alert_id              |
// | resolved               | edit the burst message to       | post a resolved line referencing the  | POST event "resolved", resolves =     |
// |                        | resolved, then post a notice    | burst's first alert and its count     | burst's first alert id                |
//
// Slack repeats are exponential because nothing can collapse them afterwards; a
// burst of 100 posts 7 messages, and every alert is in history regardless.
// Webhooks get every event because a machine consumer wants each one.
//
// Ordering. Events can arrive out of order (retries, redelivery), so bursts
// carry a generation and resolves compare occurred_at:
//
// - a resolve closes the open burst only if the burst began no later than the
//   resolve occurred. An older resolve leaves a newer burst alone: Discord and
//   Slack get no message for it, webhooks get it without `resolves`;
// - a resolve is applied before its first request: it closes the burst it
//   covers and raises the monitor's resolved-at mark. A firing that occurred
//   no later than the mark is "late" whenever it arrives, even after a newer
//   burst opened: posted with a note, never reopening or joining a burst
//   (webhook payload `late: true`). A resolve with no open burst posts a
//   standalone resolved message;
// - a repeat or resolve retried after its burst closed or was replaced never
//   edits or closes the newer burst: edits, message changes and closes are all
//   conditional on the burst's generation.
import type { AlertEnvelope, Severity } from "./envelope.js";
import type { DiscordMessage } from "./sinks/discord.js";
import { slackEscape, type SlackMessage } from "./sinks/slack.js";
import type { FoldRecord } from "./state.js";
import { alertId } from "./types.js";

const EXPLORER_TX: Record<string, string> = {
  ethereum_mainnet: "https://etherscan.io/tx/",
};
export const txUrl = (e: Pick<AlertEnvelope, "network" | "tx_hash">) =>
  Object.hasOwn(EXPLORER_TX, e.network) ? `${EXPLORER_TX[e.network]}${e.tx_hash}` : undefined;
const shortHash = (h: string) => `${h.slice(0, 10)}…${h.slice(-6)}`;
/**
 * Escape Discord markdown in envelope text. Summaries and fields carry on-chain
 * strings (token names, memo data) that anyone can choose, so `[text](url)`
 * must not render as a masked link, nor `*`, `_`, `~`, `|`, `>`, `#` as
 * formatting. The only links in a message are ones Dalmatian builds (txUrl).
 */
export const discordEscape = (s: string) => s.replace(/[\\`*_~|>[\]()<#]/g, "\\$&");
const cut = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

const GLYPH: Record<Severity, string> = { CRITICAL: "🔴", HIGH: "🟠", INFO: "🔵" };
const COLOR: Record<Severity | "resolved", number> = {
  CRITICAL: 0xe74c3c,
  HIGH: 0xe67e22,
  INFO: 0x3498db,
  resolved: 0x2ecc71,
};

/** Whether a Slack repeat posts: at counts 2, 4, 8, 16 ... */
export const slackRepeatPosts = (count: number) => count >= 2 && (count & (count - 1)) === 0;

/** A Discord timestamp, so each reader sees local time. */
const stamp = (iso: string) => `<t:${Math.floor(Date.parse(iso) / 1000)}:R>`;

function discordTx(e: AlertEnvelope): string {
  const url = txUrl(e);
  return url ? `[${shortHash(e.tx_hash)}](${url})` : `\`${e.tx_hash}\``;
}

/**
 * Discord rejects an embed whose title, description, field names and values
 * and footer exceed 6000 characters in total; a maximal envelope (2000-char
 * summary, 20 fields of 128 + 1024) would. Envelope fields are added in order
 * while they fit, the last one truncated, and a note says how many were left
 * out (they stay in history and in the webhook payload).
 */
export const DISCORD_EMBED_BUDGET = 5800;

type EmbedField = { name: string; value: string; inline?: boolean };

export function discordAlert(e: AlertEnvelope, fold?: FoldRecord, opts: { late?: boolean } = {}): DiscordMessage {
  const resolved = e.resolved === true;
  const title = cut(resolved ? `✅ RESOLVED · ${e.monitor}` : `${GLYPH[e.severity]} ${e.severity} · ${e.monitor}`, 256);
  const description = cut(discordEscape(e.summary), 4096);
  const footer = "Dalmatian";
  const fields: EmbedField[] = [
    { name: "Network", value: e.network, inline: true },
    { name: "Transaction", value: discordTx(e), inline: true },
    ...(e.log_index === undefined ? [] : [{ name: "Log index", value: String(e.log_index), inline: true }]),
    ...(e.reason === undefined ? [] : [{ name: "Why", value: discordEscape(e.reason) }]),
  ];
  if (fold && fold.count > 1) fields.push({ name: "Fired", value: `${fold.count} times since ${stamp(fold.firstAt)}` });
  if (opts.late) fields.push({ name: "Note", value: LATE_NOTE });
  const size = (fs: EmbedField[]) => fs.reduce((n, f) => n + f.name.length + f.value.length, 0);
  const omittedNote = 40;
  let left = DISCORD_EMBED_BUDGET - title.length - description.length - footer.length - size(fields) - omittedNote;
  const extra = e.fields ?? [];
  let added = 0;
  for (const f of extra) {
    const name = cut(discordEscape(f.name), 256);
    const room = Math.min(1024, left - name.length);
    if (room < 16) break;
    const value = cut(discordEscape(f.value), room);
    fields.push({ name, value });
    left -= name.length + value.length;
    added += 1;
  }
  if (added < extra.length) fields.push({ name: "More", value: `${extra.length - added} more fields in Dalmatian` });
  const url = txUrl(e);
  const here = pages(e, opts.late);
  return {
    content: here ? "@here" : "",
    embeds: [
      {
        title,
        description,
        color: resolved ? COLOR.resolved : COLOR[e.severity],
        ...(url ? { url } : {}),
        fields,
        footer: { text: footer },
        timestamp: new Date(e.occurred_at).toISOString(),
      },
    ],
    allowed_mentions: { parse: here ? ["everyone"] : [] },
  };
}

/** The short notice posted after a burst message is edited to resolved: edits do not notify. */
export function discordResolvedNotice(e: AlertEnvelope, fold: FoldRecord): DiscordMessage {
  return {
    content: "",
    embeds: [
      {
        title: cut(`✅ Resolved · ${e.monitor}`, 256),
        description: cut(
          `${discordEscape(e.summary)}\nFired ${fold.count} time${fold.count === 1 ? "" : "s"} since ${stamp(fold.firstAt)}.`,
          4096,
        ),
        color: COLOR.resolved,
        timestamp: new Date(e.occurred_at).toISOString(),
      },
    ],
    allowed_mentions: { parse: [] },
  };
}

// Slack. Envelope text (monitor, summary, fields) is attacker-chosen on-chain
// data, so it is rendered as plain_text, and `mrkdwn: false` keeps the
// fallback text unformatted too. Dalmatian's own explorer link is the only
// mrkdwn in a message, in a separate context block, and unfurls are off.

const plain = (text: string) => ({ type: "plain_text", text: cut(slackEscape(text), 3000), emoji: true });

function slackMessage(text: string, blocks: unknown[], here = false): SlackMessage {
  return {
    text: `${here ? "<!here> " : ""}${cut(slackEscape(text), 3000)}`,
    blocks: here ? [{ type: "section", text: { type: "mrkdwn", text: "<!here>" } }, ...blocks] : blocks,
    mrkdwn: false,
    unfurl_links: false,
    unfurl_media: false,
  };
}

/** The generated explorer link, alone in its block; nothing from the envelope but the validated hash. */
function slackLinks(e: AlertEnvelope): unknown[] {
  const url = txUrl(e);
  return url ? [{ type: "context", elements: [{ type: "mrkdwn", text: `<${url}|View transaction>` }] }] : [];
}

/** A page: the first post of a CRITICAL alert, not a resolve and not a late arrival. */
const pages = (e: AlertEnvelope, late?: boolean) => e.severity === "CRITICAL" && e.resolved !== true && !late;

const LATE_NOTE = "Arrived after this monitor resolved; it does not reopen the burst.";

export function slackAlert(e: AlertEnvelope, opts: { late?: boolean } = {}): SlackMessage {
  const head = e.resolved === true ? `✅ RESOLVED · ${e.monitor}` : `${GLYPH[e.severity]} ${e.severity} · ${e.monitor}`;
  const context = [e.network, `tx ${e.tx_hash}`, ...(e.log_index === undefined ? [] : [`log ${e.log_index}`])].join(
    " · ",
  );
  const extra = (e.fields ?? []).map((f) => `${cut(f.name, 128)}: ${cut(f.value, 512)}`);
  return slackMessage(
    `${head} ${e.summary}`,
    [
      {
        type: "section",
        text: plain(`${head}\n${cut(e.summary, 2900)}${e.reason === undefined ? "" : `\nWhy: ${e.reason}`}`),
      },
      ...(extra.length ? [{ type: "section", text: plain(extra.join("\n")) }] : []),
      { type: "context", elements: [plain(context), ...(opts.late ? [plain(LATE_NOTE)] : [])] },
      ...slackLinks(e),
    ],
    pages(e, opts.late),
  );
}

/** A repeat in an append-only channel: one line referencing the burst's first alert. */
export function slackRepeat(e: AlertEnvelope, fold: FoldRecord): SlackMessage {
  const text =
    `${GLYPH[e.severity]} ${e.severity} · ${e.monitor} has fired ${fold.count} times since ${fold.firstAt} ` +
    `(first alert above). Latest: ${e.summary} · tx ${e.tx_hash}`;
  return slackMessage(text, [{ type: "section", text: plain(text) }, ...slackLinks(e)]);
}

/** A resolve in an append-only channel: a new message naming the burst it closes. */
export function slackResolved(e: AlertEnvelope, fold?: FoldRecord): SlackMessage {
  const burst = fold
    ? ` Closes the burst that began ${fold.firstAt} (${fold.count} alert${fold.count === 1 ? "" : "s"}).`
    : "";
  const text = `✅ RESOLVED · ${e.monitor} ${e.summary}${burst} · tx ${e.tx_hash}`;
  return slackMessage(text, [{ type: "section", text: plain(text) }, ...slackLinks(e)]);
}

export interface WebhookPayload {
  type: "dalmatian.alert";
  version: 1;
  event: "alert" | "resolved";
  id: string;
  team: string;
  monitor: string;
  severity: Severity;
  network: string;
  tx_hash: string;
  /** Absent when the match has no event: a function call, or the transaction alone. */
  log_index?: number;
  block_number?: number;
  occurred_at: string;
  summary: string;
  /** Why the monitor exists, as the team wrote it; absent when it has none. */
  reason?: string;
  fields: { name: string; value: string }[];
  explorer_url?: string;
  /** The burst this alert belongs to on this channel; count 1 for the first. */
  burst?: { first_alert_id: string; first_at: string; count: number };
  /** On a resolve: the first alert of the burst it closes, when one was open. */
  resolves?: string;
  /** A firing that occurred no later than a resolve already delivered: it belongs to no open burst. */
  late?: true;
  /** A test alert a person sent during setup (POST /channels/{name}/test); no on-chain event happened. */
  test?: true;
}

export function webhookPayload(e: AlertEnvelope, fold?: FoldRecord, opts: { late?: boolean } = {}): WebhookPayload {
  const resolved = e.resolved === true;
  const url = txUrl(e);
  return {
    type: "dalmatian.alert",
    version: 1,
    event: resolved ? "resolved" : "alert",
    id: alertId(e),
    team: e.team_id,
    monitor: e.monitor,
    severity: e.severity,
    network: e.network,
    tx_hash: e.tx_hash,
    ...(e.log_index === undefined ? {} : { log_index: e.log_index }),
    ...(e.block_number !== undefined ? { block_number: e.block_number } : {}),
    occurred_at: new Date(e.occurred_at).toISOString(),
    summary: e.summary,
    ...(e.reason === undefined ? {} : { reason: e.reason }),
    fields: e.fields ?? [],
    ...(url ? { explorer_url: url } : {}),
    ...(fold && !resolved
      ? { burst: { first_alert_id: fold.firstAlertId, first_at: fold.firstAt, count: fold.count } }
      : {}),
    ...(fold && resolved ? { resolves: fold.firstAlertId } : {}),
    ...(opts.late ? { late: true as const } : {}),
  };
}

// Test alerts. A person sends one during setup to see that a channel works before any real event fires. The
// message is fixed and marked as a test in its title and text: it names the channel (and the monitor, when the person
// named one) and says that no on-chain event happened. It never mentions anyone, at any severity.

/** One test send, as test-alert.ts builds it. */
export interface TestAlert {
  /** Random per send, so a receiver that dedupes on the id never drops a second test. */
  id: string;
  team: string;
  channel: string;
  /** The monitor the person named, if any. */
  monitor?: string;
  /** The monitor's network, or the deployment's first; only the webhook payload carries it. */
  network: string;
  /** ISO 8601 UTC. */
  at: string;
}

/** The webhook payload's tx_hash on a test alert: there is no transaction. */
export const TEST_TX_HASH = `0x${"0".repeat(64)}`;

const testTitle = (t: TestAlert) => `Test alert · ${t.monitor ?? t.channel}`;

/** The test alert's text, the same for every channel type. */
export function testAlertSummary(t: TestAlert): string {
  if (t.monitor === undefined) {
    return `This is a test alert from Dalmatian for channel ${t.channel}. No on-chain event happened. If you can read this, alerts sent to the channel reach it.`;
  }
  return `This is a test alert from Dalmatian for monitor ${t.monitor} on channel ${t.channel}. No on-chain event happened. If you can read this, the monitor's alerts reach this channel.`;
}

export function discordTestAlert(t: TestAlert): DiscordMessage {
  return {
    content: "",
    embeds: [
      {
        title: cut(testTitle(t), 256),
        description: cut(discordEscape(testAlertSummary(t)), 4096),
        color: COLOR.INFO,
        fields: [
          { name: "Channel", value: cut(discordEscape(t.channel), 1024), inline: true },
          ...(t.monitor !== undefined
            ? [{ name: "Monitor", value: cut(discordEscape(t.monitor), 1024), inline: true }]
            : []),
        ],
        footer: { text: "Dalmatian" },
        timestamp: t.at,
      },
    ],
    allowed_mentions: { parse: [] },
  };
}

export function slackTestAlert(t: TestAlert): SlackMessage {
  const head = testTitle(t);
  const text = testAlertSummary(t);
  return slackMessage(`${head} ${text}`, [{ type: "section", text: plain(`${head}\n${text}`) }]);
}

/**
 * The usual payload with `test: true`, so a consumer can tell it apart and drop it. `monitor` is the named monitor,
 * or the channel when none was named; the severity is INFO and `tx_hash` is all zeros.
 */
export function webhookTestPayload(t: TestAlert): WebhookPayload {
  return {
    type: "dalmatian.alert",
    version: 1,
    event: "alert",
    id: t.id,
    team: t.team,
    monitor: t.monitor ?? t.channel,
    severity: "INFO",
    network: t.network,
    tx_hash: TEST_TX_HASH,
    occurred_at: t.at,
    summary: testAlertSummary(t),
    fields: [],
    test: true,
  };
}
