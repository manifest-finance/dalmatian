// Discord webhook client. It has
// ?wait=true posts that return the message id, PATCH edits for folding,
// the request timeout, one inline wait for a short 429, a RetryableError for a
// longer one or a 5xx, MessageNotFoundError on a 404 edit, and error messages
// that never quote the webhook URL. A permanent 4xx throws
// PermanentError so the delivery is dead-lettered, the inline-wait ceiling is
// the shared MAX_INLINE_WAIT_MS cut to the delivery deadline, the URL must be a
// Discord webhook (destination.ts), errors carry only the status and Discord's
// numeric code (never response text), and the receipt is parsed defensively.
import { assertDiscordUrl, guardedFetch } from "./destination.js";
import {
  PermanentError,
  RetryableError,
  boundedText,
  realSleep,
  request,
  delayMs,
  retryAfterMs,
  waitInline,
  type CallOptions,
  type Sleep,
} from "./http.js";

export interface DiscordEmbed {
  title: string;
  description?: string;
  color: number;
  url?: string;
  fields?: { name: string; value: string; inline?: boolean }[];
  footer?: { text: string };
  timestamp?: string;
}
export interface DiscordMessage {
  content: string;
  embeds: DiscordEmbed[];
  /** Empty, or "everyone" for the @here Dalmatian puts in `content` on a page (render.ts). */
  allowed_mentions: { parse: "everyone"[] };
}

/** Discord no longer has the message (deleted by hand, or past its retention). */
export class MessageNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MessageNotFoundError";
  }
}

/**
 * The webhook URL with a path suffix and query parameters added, keeping any
 * query the webhook already has (such as `thread_id`).
 */
function withPath(webhookUrl: string, suffix: string, query: Record<string, string> = {}): string {
  const url = new URL(webhookUrl);
  url.pathname = url.pathname.replace(/\/$/, "") + suffix;
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return url.toString();
}

/** A message id: Discord's are numeric snowflakes. Anything else in a receipt is ignored. */
const MESSAGE_ID = /^[A-Za-z0-9]{1,32}$/;

/** Discord's numeric JSON error code (10015 Unknown Webhook, 50027 Invalid Webhook Token), when it is one. */
async function discordCode(res: Response): Promise<number | undefined> {
  try {
    const body = JSON.parse(await boundedText(res)) as { code?: unknown };
    return Number.isInteger(body.code) && (body.code as number) > 0 && (body.code as number) < 1e6
      ? (body.code as number)
      : undefined;
  } catch {
    return undefined;
  }
}

export class DiscordClient {
  constructor(
    private readonly fetchFn: typeof fetch = guardedFetch(),
    private readonly sleep: Sleep = realSleep,
  ) {}

  private async call(
    url: string,
    method: "POST" | "PATCH",
    msg: DiscordMessage,
    opts: CallOptions | undefined,
    retried = false,
  ): Promise<Response> {
    const label = `discord ${method}`;
    const res = await request(
      this.fetchFn,
      label,
      url,
      { method, headers: { "content-type": "application/json" }, body: JSON.stringify(msg) },
      opts,
    );
    if (res.ok) {
      return res;
    } else if (res.status === 429) {
      // Discord puts retry_after (seconds) in the body; Retry-After as a fallback,
      // also when the body's value is not a usable finite delay.
      let bodyWait: number | undefined;
      try {
        const body = JSON.parse(await boundedText(res)) as { retry_after?: unknown };
        bodyWait = delayMs(body.retry_after);
      } catch {
        bodyWait = undefined;
      }
      const waitMs = bodyWait ?? retryAfterMs(res) ?? 1000;
      if (!retried && (await waitInline(this.sleep, waitMs, opts))) {
        return this.call(url, method, msg, opts, true);
      } else {
        throw new RetryableError(`${label} 429`, waitMs);
      }
    } else if (res.status >= 500) {
      throw new RetryableError(`${label} ${res.status}`);
    } else if (res.status === 404 && method === "PATCH") {
      throw new MessageNotFoundError(`${label} 404`);
    } else {
      const code = await discordCode(res);
      throw new PermanentError(code ? `${label} ${res.status} code ${code}` : `${label} ${res.status}`, res.status);
    }
  }

  /**
   * Post and return the new message's id. The id is undefined when the
   * receipt is unreadable: the message was posted, so this is not an error
   * (retrying would post it twice), but it cannot be edited later.
   */
  async post(webhookUrl: string, msg: DiscordMessage, opts?: CallOptions): Promise<{ id?: string }> {
    assertDiscordUrl(webhookUrl);
    const res = await this.call(withPath(webhookUrl, "", { wait: "true" }), "POST", msg, opts);
    let id: unknown;
    try {
      id = (JSON.parse(await boundedText(res)) as { id?: unknown }).id;
    } catch {
      id = undefined;
    }
    return typeof id === "string" && MESSAGE_ID.test(id) ? { id } : {};
  }

  async edit(webhookUrl: string, messageId: string, msg: DiscordMessage, opts?: CallOptions): Promise<void> {
    assertDiscordUrl(webhookUrl);
    await this.call(withPath(webhookUrl, `/messages/${encodeURIComponent(messageId)}`), "PATCH", msg, opts);
  }
}
