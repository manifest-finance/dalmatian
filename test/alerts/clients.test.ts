// Channel clients against a fake fetch: 429 handling, retryable and permanent
// failures, and the webhook URL never appearing in an error.
import assert from "node:assert/strict";
import { DiscordClient, MessageNotFoundError } from "../../src/alerts/sinks/discord.js";
import { MAX_RETRY_AFTER_MS, PermanentError, RetryableError, retryAfterMs } from "../../src/alerts/sinks/http.js";
import { SlackClient } from "../../src/alerts/sinks/slack.js";
import { WebhookClient } from "../../src/alerts/sinks/webhook.js";
import { DISCORD_A, FakeHttp, HOOK_A, SLACK_A, json, ok, publicResolver } from "./support.js";

const msg = { content: "", embeds: [{ title: "t", color: 1 }], allowed_mentions: { parse: [] as never[] } };
const hi = { text: "hi", mrkdwn: false as const, unfurl_links: false as const, unfurl_media: false as const };

async function rejection(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a rejection");
}

function noSecret(err: Error, url: string) {
  const token = url.split("/").pop()!;
  assert.ok(!err.message.includes(token), `error quotes the secret: ${err.message}`);
  assert.ok(!String(err.stack).includes(token), "stack quotes the secret");
}

describe("DiscordClient", () => {
  it("posts with wait=true and returns the message id; edits with PATCH", async () => {
    const http = new FakeHttp().discordOk("https://discord.com");
    const c = new DiscordClient(http.fetch);
    const { id } = await c.post(DISCORD_A, msg);
    assert.equal(id, "msg1");
    await c.edit(DISCORD_A, id!, msg);
    assert.equal(http.calls[0].url, `${DISCORD_A}?wait=true`);
    assert.equal(http.calls[1].url, `${DISCORD_A}/messages/${id}`);
    assert.equal(http.calls[1].method, "PATCH");
    assert.deepEqual(http.calls[0].body.allowed_mentions, { parse: [] });
  });

  it("waits out a short 429 once (retry_after in the body)", async () => {
    const http = new FakeHttp().route(DISCORD_A, (_c, n) =>
      n === 1 ? json(429, { retry_after: 0.4 }) : json(200, { id: "m1" }),
    );
    const sleeps: number[] = [];
    const out = await new DiscordClient(http.fetch, async (ms) => void sleeps.push(ms)).post(DISCORD_A, msg);
    assert.equal(out.id, "m1");
    assert.deepEqual(sleeps, [400]);
  });

  it("throws RetryableError carrying the wait for a long 429, without sleeping", async () => {
    const http = new FakeHttp().route(DISCORD_A, () => json(429, { retry_after: 30 }));
    const sleeps: number[] = [];
    const err = await rejection(new DiscordClient(http.fetch, async (ms) => void sleeps.push(ms)).post(DISCORD_A, msg));
    assert.ok(err instanceof RetryableError);
    assert.equal(err.retryAfterMs, 30000);
    assert.deepEqual(sleeps, []);
    noSecret(err, DISCORD_A);
  });

  it("ignores a retry_after too large to represent", async () => {
    const body = new Response(`{"retry_after": 1e400}`, {
      status: 429,
      headers: { "content-type": "application/json" },
    });
    const http = new FakeHttp().route(DISCORD_A, () => body);
    const err = await rejection(new DiscordClient(http.fetch, async () => undefined).post(DISCORD_A, msg));
    assert.ok(err instanceof RetryableError);
    assert.ok(Number.isFinite(err.retryAfterMs), String(err.retryAfterMs));
  });

  it("falls back to the Retry-After header when retry_after converts to no finite delay, and clamps long ones", async () => {
    const limited = (body: string, headers: Record<string, string> = {}) =>
      new Response(body, { status: 429, headers: { "content-type": "application/json", ...headers } });
    const post = async (res: Response) => {
      const http = new FakeHttp().route(DISCORD_A, () => res);
      return rejection(new DiscordClient(http.fetch, async () => undefined).post(DISCORD_A, msg));
    };
    const fallback = await post(limited(`{"retry_after": 1e308}`, { "retry-after": "60" }));
    assert.ok(fallback instanceof RetryableError);
    assert.equal(fallback.retryAfterMs, 60000, "1e308 s is Infinity ms: the header is used");
    const clamped = await post(limited(`{"retry_after": 1e12}`));
    assert.ok(clamped instanceof RetryableError);
    assert.equal(clamped.retryAfterMs, MAX_RETRY_AFTER_MS);
  });

  it("gives up on a second short 429", async () => {
    const http = new FakeHttp().route(DISCORD_A, () => json(429, { retry_after: 0.1 }));
    const err = await rejection(new DiscordClient(http.fetch, async () => {}).post(DISCORD_A, msg));
    assert.ok(err instanceof RetryableError);
    assert.equal(http.calls.length, 2);
  });

  it("classifies 5xx as retryable, 404 edit as gone, other 4xx as permanent", async () => {
    const c5 = new DiscordClient(new FakeHttp().route(DISCORD_A, () => json(502, {})).fetch);
    assert.ok((await rejection(c5.post(DISCORD_A, msg))) instanceof RetryableError);
    const c404 = new DiscordClient(
      new FakeHttp().route(DISCORD_A, () => json(404, { message: "Unknown Message" })).fetch,
    );
    assert.ok((await rejection(c404.edit(DISCORD_A, "m1", msg))) instanceof MessageNotFoundError);
    const err = await rejection(c404.post(DISCORD_A, msg));
    assert.ok(err instanceof PermanentError);
    noSecret(err, DISCORD_A);
  });

  it("turns a network failure into a RetryableError that does not quote the URL", async () => {
    // FakeHttp throws a TypeError quoting the URL for an unrouted host.
    const err = await rejection(new DiscordClient(new FakeHttp().fetch).post(DISCORD_A, msg));
    assert.ok(err instanceof RetryableError);
    noSecret(err, DISCORD_A);
  });

  it("refuses a non-https URL before any request", async () => {
    const http = new FakeHttp();
    const err = await rejection(new DiscordClient(http.fetch).post("http://discord.com/api/webhooks/1/tok", msg));
    assert.ok(err instanceof PermanentError);
    assert.equal(http.calls.length, 0);
    noSecret(err, "http://discord.com/api/webhooks/1/tok");
  });
});

describe("SlackClient and WebhookClient", () => {
  it("Slack: waits out a short 429 (Retry-After header) once", async () => {
    const http = new FakeHttp().route(SLACK_A, (_c, n) => (n === 1 ? json(429, {}, { "retry-after": "1" }) : ok()));
    const sleeps: number[] = [];
    await new SlackClient(http.fetch, async (ms) => void sleeps.push(ms)).post(SLACK_A, hi);
    assert.deepEqual(sleeps, [1000]);
    assert.equal(http.calls.length, 2);
  });

  it("Slack: a long 429 is retryable with its Retry-After", async () => {
    const http = new FakeHttp().route(SLACK_A, () => json(429, {}, { "retry-after": "60" }));
    const err = await rejection(new SlackClient(http.fetch, async () => {}).post(SLACK_A, hi));
    assert.ok(err instanceof RetryableError);
    assert.equal(err.retryAfterMs, 60000);
    noSecret(err, SLACK_A);
  });

  it("Slack: channel_is_archived (410) and invalid_token (403) are permanent", async () => {
    for (const status of [403, 404, 410]) {
      const http = new FakeHttp().route(SLACK_A, () => new Response("channel_is_archived", { status }));
      const err = await rejection(new SlackClient(http.fetch).post(SLACK_A, hi));
      assert.ok(err instanceof PermanentError, String(status));
      noSecret(err, SLACK_A);
    }
  });

  it("Webhook: sends the event id header; 5xx and 408 retry, 400 is permanent, a redirect is refused", async () => {
    const http = new FakeHttp().route(HOOK_A, () => ok());
    await new WebhookClient(http.fetch, undefined, publicResolver).post(HOOK_A, { a: 1 }, "abc");
    assert.equal(http.calls[0].headers["x-dalmatian-event-id"], "abc");
    for (const [status, kind] of [
      [500, RetryableError],
      [408, RetryableError],
      [400, PermanentError],
      [301, PermanentError],
    ] as const) {
      const h = new FakeHttp().route(HOOK_A, () => new Response("", { status }));
      const err = await rejection(new WebhookClient(h.fetch, undefined, publicResolver).post(HOOK_A, {}, "x"));
      assert.ok(err instanceof kind, String(status));
    }
  });

  it("reads Retry-After as seconds or an HTTP date", () => {
    const now = Date.parse("2026-12-01T12:00:00Z");
    assert.equal(retryAfterMs(new Response("", { headers: { "retry-after": "2.5" } })), 2500);
    assert.equal(
      retryAfterMs(new Response("", { headers: { "retry-after": "Tue, 01 Dec 2026 12:00:10 GMT" } }), now),
      10000,
    );
    assert.equal(retryAfterMs(new Response("")), undefined);
    assert.equal(retryAfterMs(new Response("", { headers: { "retry-after": "soon" } })), undefined);
    assert.equal(
      retryAfterMs(new Response("", { headers: { "retry-after": "9".repeat(400) } })),
      undefined,
      "a delay too large to represent is unreadable, not Infinity",
    );
  });
});

describe("destination responses never reach an error", () => {
  // A provider, proxy or server can echo the request target into its body.
  const echo = (url: string) => `upstream rejected POST ${url} (token ${url.split("/").pop()})`;

  it("Discord: a 4xx body quoting the URL yields only the status and Discord's numeric code", async () => {
    const http = new FakeHttp().route(DISCORD_A, () => json(401, { message: echo(DISCORD_A), code: 50027 }));
    const err = await rejection(new DiscordClient(http.fetch).post(DISCORD_A, msg));
    assert.ok(err instanceof PermanentError);
    assert.equal(err.message, "discord POST 401 code 50027");
    noSecret(err, DISCORD_A);
    const gone = new FakeHttp().route(DISCORD_A, () => json(404, { message: echo(DISCORD_A) }));
    const e404 = await rejection(new DiscordClient(gone.fetch).edit(DISCORD_A, "m1", msg));
    assert.equal(e404.message, "discord PATCH 404");
  });

  it("Discord: a non-numeric code and a 429 body are ignored", async () => {
    const http = new FakeHttp().route(DISCORD_A, () => json(400, { code: echo(DISCORD_A) }));
    assert.equal((await rejection(new DiscordClient(http.fetch).post(DISCORD_A, msg))).message, "discord POST 400");
    const limited = new FakeHttp().route(DISCORD_A, () => new Response(echo(DISCORD_A), { status: 429 }));
    const err = await rejection(new DiscordClient(limited.fetch, async () => {}).post(DISCORD_A, msg));
    assert.ok(err instanceof RetryableError);
    noSecret(err, DISCORD_A);
  });

  it("Discord: an unreadable receipt is a posted message without an id, not an error", async () => {
    for (const body of [echo(DISCORD_A), JSON.stringify({ id: echo(DISCORD_A) }), JSON.stringify({ id: 12 })]) {
      const http = new FakeHttp().route(DISCORD_A, () => new Response(body, { status: 200 }));
      assert.deepEqual(await new DiscordClient(http.fetch).post(DISCORD_A, msg), {});
    }
  });

  it("Slack: only a known error string is kept; any other body is dropped", async () => {
    const known = new FakeHttp().route(SLACK_A, () => new Response("invalid_token", { status: 403 }));
    assert.equal((await rejection(new SlackClient(known.fetch).post(SLACK_A, hi))).message, "slack 403 invalid_token");
    const echoed = new FakeHttp().route(SLACK_A, () => new Response(echo(SLACK_A), { status: 400 }));
    const err = await rejection(new SlackClient(echoed.fetch).post(SLACK_A, hi));
    assert.equal(err.message, "slack 400");
    noSecret(err, SLACK_A);
  });

  it("Webhook: a 4xx or 5xx body quoting the URL yields only the status", async () => {
    for (const status of [400, 403, 500]) {
      const http = new FakeHttp().route(HOOK_A, () => new Response(echo(HOOK_A), { status }));
      const err = await rejection(new WebhookClient(http.fetch, undefined, publicResolver).post(HOOK_A, {}, "x"));
      assert.equal(err.message, `webhook ${status}`);
      assert.ok(!err.message.includes("hooks.acme.example"));
    }
  });

  it("a deadline already passed makes no request; a short one cuts the inline wait", async () => {
    const http = new FakeHttp().route(SLACK_A, () => json(429, {}, { "retry-after": "1" }));
    const sleeps: number[] = [];
    const client = new SlackClient(http.fetch, async (ms) => void sleeps.push(ms));
    const past = await rejection(client.post(SLACK_A, hi, { deadline: Date.now() - 1 }));
    assert.equal(past.message, "slack deadline reached");
    assert.equal(http.calls.length, 0);
    const soon = await rejection(client.post(SLACK_A, hi, { deadline: Date.now() + 1500 }));
    assert.ok(soon instanceof RetryableError);
    assert.deepEqual(sleeps, [], "no inline wait that the deadline cannot cover");
    assert.equal(http.calls.length, 1);
  });
});
