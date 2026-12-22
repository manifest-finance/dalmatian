// Slack incoming-webhook client. New for Dalmatian (alerting speaks only Discord
// and Better Stack). Incoming webhooks are append-only: a posted message cannot
// be edited or deleted, so folding and resolves post new messages (render.ts).
import { assertSlackUrl, guardedFetch } from "./destination.js";
import { postJson, realSleep, type CallOptions, type Sleep } from "./http.js";

export interface SlackMessage {
  /** Fallback text for notifications. Plain text: `mrkdwn: false` below. */
  text: string;
  blocks?: unknown[];
  /** Always false: envelope text is shown as written, never formatted or auto-linked. */
  mrkdwn: false;
  /** Always false: no link or media previews, including for Dalmatian's own explorer links. */
  unfurl_links: false;
  unfurl_media: false;
}

/**
 * Slack's incoming webhooks answer 200 "ok"; failures are 4xx with a short
 * error string (invalid_token, channel_is_archived, no_service, ...), which are
 * permanent (the code is kept only when it is one of Slack's known strings),
 * and 429 with Retry-After, which is waited out once inline when
 * short and otherwise retried later.
 */
export class SlackClient {
  constructor(
    private readonly fetchFn: typeof fetch = guardedFetch(),
    private readonly sleep: Sleep = realSleep,
  ) {}

  async post(webhookUrl: string, msg: SlackMessage, opts?: CallOptions): Promise<void> {
    assertSlackUrl(webhookUrl);
    await postJson(this.fetchFn, this.sleep, "slack", webhookUrl, msg, {}, opts);
  }
}

/**
 * Escape & < > for Slack text. Needed even in plain_text and `mrkdwn: false`
 * text, where `<!channel>` or `<url|label>` would otherwise still be parsed.
 */
export const slackEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
