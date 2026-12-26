// POST /v1/teams/{team}/channels/{name}/test: one marked test alert, sent straight to the channel with the
// router's own clients over a fake HTTP layer.
import assert from "node:assert/strict";
import { DiscordClient } from "../../src/alerts/sinks/discord.js";
import { SlackClient } from "../../src/alerts/sinks/slack.js";
import { WebhookClient } from "../../src/alerts/sinks/webhook.js";
import { assertMatchesContract } from "../../src/contract/openapi.js";
import { newSigningKey, packWebhookSecret } from "../../src/secrets/webhook-secret.js";
import { MemoryStores } from "../../src/store/memory.js";
import { DISCORD_A, FakeHttp, HOOK_A, json, ok, publicResolver, SLACK_A } from "../alerts/support.js";
import { startTestServer, type TestServer } from "../support/server.js";
import { testSendStoreTests } from "../support/test-sends.js";

const TEST = "/v1/teams/{team}/channels/{name}/test";
const MONITOR = {
  name: "Big transfer",
  network: "ethereum_mainnet",
  address: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd",
  events: ["event Transfer(address indexed from, address indexed to, uint256 value)"],
  severity: "CRITICAL",
  channels: ["ops"],
};

describe("channel test alerts", () => {
  let clock = Date.parse("2026-12-21T10:00:00Z");
  let mock: TestServer;
  let http: FakeHttp;

  beforeEach(async () => {
    clock = Date.parse("2026-12-21T10:00:00Z");
    http = new FakeHttp()
      .discordOk(DISCORD_A)
      .route(SLACK_A, () => ok())
      .route(HOOK_A, () => ok());
    const sleep = async () => {};
    mock = await startTestServer({
      now: () => clock,
      sinks: {
        discord: new DiscordClient(http.fetch, sleep),
        slack: new SlackClient(http.fetch, sleep),
        webhook: new WebhookClient(http.fetch, sleep, publicResolver),
      },
    });
    const add = async (name: string, type: "discord" | "slack" | "webhook", secret: string) =>
      mock.stores.teams.addChannel("acme", { name, type }, await mock.cipher.encrypt(secret, { team: "acme", channel: name }));
    await add("ops", "discord", DISCORD_A);
    await add("ops-slack", "slack", SLACK_A);
    await add("hooks", "webhook", packWebhookSecret(HOOK_A, newSigningKey()));
    mock.seedMonitors("acme", [MONITOR]);
  });
  afterEach(async () => {
    await mock.close();
  });

  async function send(channel: string, o: { body?: unknown; team?: string; token?: string | null } = {}) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (o.token !== null) headers.authorization = `Bearer ${o.token ?? "test-token"}`;
    const res = await fetch(`${mock.url}/v1/teams/${o.team ?? "acme"}/channels/${encodeURIComponent(channel)}/test`, {
      method: "POST",
      headers,
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    });
    const text = await res.text();
    const body = text ? JSON.parse(text) : undefined;
    assertMatchesContract("POST", TEST, res.status, body);
    return { status: res.status, body, text, headers: res.headers };
  }

  it("sends a marked test alert to a Discord channel, with no body, and records no alert", async () => {
    const r = await send("ops");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { delivered: true });
    const calls = http.to(DISCORD_A);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "POST");
    const embed = calls[0].body.embeds[0];
    assert.equal(embed.title, "Test alert · ops");
    assert.match(embed.description, /No on-chain event happened/);
    assert.equal(calls[0].body.content, "");
    assert.deepEqual(calls[0].body.allowed_mentions, { parse: [] });
    assert.deepEqual(await mock.stores.alerts.list("acme", { limit: 10 }), []);
  });

  it("names the monitor when the body gives one, and never pages for a CRITICAL monitor", async () => {
    const r = await send("ops", { body: { monitor: "Big transfer" } });
    assert.deepEqual(r.body, { delivered: true });
    const msg = http.to(DISCORD_A)[0].body;
    assert.equal(msg.embeds[0].title, "Test alert · Big transfer");
    assert.match(msg.embeds[0].description, /monitor Big transfer on channel ops/);
    assert.equal(msg.content, "");
  });

  it("sends to Slack and to a signed webhook, marked as a test", async () => {
    assert.deepEqual((await send("ops-slack")).body, { delivered: true });
    const slack = http.to(SLACK_A)[0].body;
    assert.match(slack.text, /^Test alert · ops-slack /);
    assert.match(slack.text, /No on-chain event happened/);

    assert.deepEqual((await send("hooks")).body, { delivered: true });
    const [hook] = http.to(HOOK_A);
    assert.equal(hook.body.test, true);
    assert.equal(hook.body.type, "dalmatian.alert");
    assert.equal(hook.body.event, "alert");
    assert.equal(hook.body.severity, "INFO");
    assert.equal(hook.body.team, "acme");
    assert.equal(hook.body.monitor, "hooks");
    assert.equal(hook.body.network, "ethereum_mainnet");
    assert.equal(hook.body.occurred_at, "2026-12-21T10:00:00.000Z");
    assert.equal(hook.headers["x-dalmatian-event-id"], hook.body.id);
    assert.match(hook.headers["x-dalmatian-signature"], /^v1=[0-9a-f]{64}$/);
  });

  it("each send has its own id, so a receiver's dedupe never drops a second test", async () => {
    await send("hooks");
    await send("hooks");
    const [a, b] = http.to(HOOK_A);
    assert.notEqual(a.body.id, b.body.id);
  });

  it("reports the destination's refusal as delivered false, never quoting the URL", async () => {
    http.route(DISCORD_A, () => json(404, { code: 10015, message: `Unknown Webhook ${DISCORD_A}` }));
    const r = await send("ops");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { delivered: false, error: "discord POST 404 code 10015" });
    http.route(SLACK_A, () => new Response("no_service", { status: 404 }));
    assert.deepEqual((await send("ops-slack")).body, { delivered: false, error: "slack 404 no_service" });
    http.route(HOOK_A, () => {
      throw new TypeError("fetch failed");
    });
    const hook = await send("hooks");
    assert.deepEqual(hook.body, { delivered: false, error: "webhook request failed (TypeError)" });
    // The seeded channel's URL is not a Discord webhook: refused before any request.
    const policy = await send("security");
    assert.equal(policy.body.delivered, false);
    for (const t of [r.text, hook.text, policy.text]) {
      assert.ok(!t.includes("discord.com") && !t.includes("hooks.acme.example") && !t.includes("hooks.example"));
    }
    assert.ok(!JSON.stringify(mock.infos).includes("acme-token"));
  });

  it("a team token may send a test alert", async () => {
    const res = await fetch(`${mock.url}/v1/teams/acme/tokens`, {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ name: "agent" }),
    });
    const { token } = (await res.json()) as { token: string };
    assert.deepEqual((await send("ops", { token })).body, { delivered: true });
  });

  it("404 for an unknown team, channel or monitor, sending nothing", async () => {
    for (const r of [
      await send("ops", { team: "globex" }),
      await send("nope"),
      await send("ops", { body: { monitor: "Nope" } }),
    ]) {
      assert.equal(r.status, 404);
      assert.equal(r.body.error.code, "not_found");
    }
    assert.equal(http.calls.length, 0);
  });

  it("404 when the channel is deleted between reading the team and reading its secret, sending nothing", async () => {
    mock.stores.teams.channelSecret = async () => null;
    const r = await send("ops");
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, "not_found");
    assert.match(r.body.error.message, /channel ops not found/);
    assert.equal(http.calls.length, 0);
  });

  it("422 for a malformed body, or a monitor that does not alert the channel", async () => {
    for (const body of [{ monitor: 1 }, { monitor: "" }, { other: "x" }, [], "ops"]) {
      const r = await send("ops", { body });
      assert.equal(r.status, 422, JSON.stringify(body));
      assert.equal(r.body.error.code, "validation_failed");
    }
    const r = await send("ops-slack", { body: { monitor: "Big transfer" } });
    assert.equal(r.status, 422);
    assert.match(r.body.error.message, /does not alert channel ops-slack/);
    assert.equal(http.calls.length, 0);
  });

  it("401 without a bearer", async () => {
    const r = await send("ops", { token: null });
    assert.equal(r.status, 401);
    assert.equal(http.calls.length, 0);
  });

  it("429 past 5 sends a minute per team, over all its channels, until the next minute", async () => {
    for (const channel of ["ops", "ops-slack", "hooks", "ops", "ops"]) {
      assert.equal((await send(channel)).status, 200, channel);
    }
    clock += 15_000;
    const r = await send("ops-slack");
    assert.equal(r.status, 429);
    assert.equal(r.body.error.code, "rate_limited");
    assert.equal(r.body.error.details, undefined, "no reason: that is sign-up's");
    assert.equal(r.headers.get("retry-after"), "45");
    assert.equal(http.calls.length, 5);
    clock += 45_000;
    assert.equal((await send("ops-slack")).status, 200);
  });
});

describe("test alert send counter (memory)", () => {
  const stores = new MemoryStores();
  testSendStoreTests(() => stores);
});
