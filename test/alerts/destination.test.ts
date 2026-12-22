// Channel URL checks at delivery (SSRF): provider-bound Discord and Slack URLs,
// and generic webhooks that must not reach non-public addresses.
import assert from "node:assert/strict";
import { discordEscape } from "../../src/alerts/render.js";
import { createServer, type Server } from "node:net";
import {
  assertDiscordUrl,
  assertPublicWebhook,
  assertSlackUrl,
  guardedFetch,
  guardedLookup,
  isBlockedAddress,
} from "../../src/alerts/sinks/destination.js";
import { PermanentError, RetryableError } from "../../src/alerts/sinks/http.js";
import { WebhookClient } from "../../src/alerts/sinks/webhook.js";
import { FakeHttp, ok } from "./support.js";

const resolveTo =
  (...ips: string[]) =>
  async () =>
    ips;

describe("channel destinations", () => {
  it("binds Discord channels to Discord webhook URLs", () => {
    assert.doesNotThrow(() => assertDiscordUrl("https://discord.com/api/webhooks/1/tok"));
    assert.doesNotThrow(() => assertDiscordUrl("https://discordapp.com/api/webhooks/1/tok?thread_id=2"));
    for (const bad of [
      "https://evil.example/api/webhooks/1/tok",
      "https://discord.com.evil.example/api/webhooks/1/tok",
      "https://discord.com/api/v10/users/@me",
      "https://discord.com:8443/api/webhooks/1/tok",
      "https://user:pw@discord.com/api/webhooks/1/tok",
      "http://discord.com/api/webhooks/1/tok",
    ]) {
      assert.throws(() => assertDiscordUrl(bad), PermanentError, bad);
    }
  });

  it("binds Slack channels to hooks.slack.com", () => {
    assert.doesNotThrow(() => assertSlackUrl("https://hooks.slack.com/services/T/B/x"));
    assert.doesNotThrow(() => assertSlackUrl("https://hooks.slack.com/triggers/T/1/x"));
    for (const bad of [
      "https://slack.com/api/chat.postMessage",
      "https://hooks.slack.com.evil.example/services/x",
      "https://10.0.0.1/services/x",
    ]) {
      assert.throws(() => assertSlackUrl(bad), PermanentError, bad);
    }
  });

  it("classifies non-public addresses", () => {
    for (const ip of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "fe80::1",
      "fd00::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "224.0.0.1",
    ]) {
      assert.equal(isBlockedAddress(ip), true, ip);
    }
    for (const ip of ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
      assert.equal(isBlockedAddress(ip), false, ip);
    }
    assert.equal(isBlockedAddress("not-an-ip"), true);
  });

  it("refuses generic webhooks that name or resolve to a non-public address", async () => {
    await assert.doesNotReject(assertPublicWebhook("https://hooks.example.com/x", resolveTo("93.184.216.34")));
    for (const [url, ips] of [
      ["https://127.0.0.1/x", []],
      ["https://[::1]/x", []],
      ["https://169.254.169.254/latest/meta-data", []],
      ["https://localhost/x", ["93.184.216.34"]],
      ["https://svc.internal/x", ["93.184.216.34"]],
      ["https://rebind.example/x", ["93.184.216.34", "10.0.0.5"]],
      ["https://nothing.example/x", []],
    ] as const) {
      await assert.rejects(assertPublicWebhook(url, resolveTo(...ips)), PermanentError, url);
    }
  });

  it("treats an unresolvable host as permanent and a lookup failure as retryable", async () => {
    const fail = (code: string) => async () => {
      throw Object.assign(new Error(`lookup failed for secret.example`), { code });
    };
    await assert.rejects(assertPublicWebhook("https://secret.example/x", fail("ENOTFOUND")), PermanentError);
    const err = await assertPublicWebhook("https://secret.example/x", fail("EAI_AGAIN")).catch((e) => e);
    assert.ok(err instanceof RetryableError);
    assert.ok(!err.message.includes("secret.example"));
  });

  it("WebhookClient checks the destination before any request", async () => {
    const http = new FakeHttp().route("https://", ok);
    const c = new WebhookClient(http.fetch, async () => {}, resolveTo("10.0.0.1"));
    await assert.rejects(c.post("https://hooks.example.com/x", {}, "id"), PermanentError);
    assert.equal(http.calls.length, 0);
  });
});

describe("Discord markdown escaping", () => {
  it("neutralises masked links and formatting from envelope text", () => {
    const s = discordEscape("[Claim airdrop](https://phish.example) **now** <@&123> # big");
    assert.ok(!/(^|[^\\])\[Claim airdrop\]\(/.test(s), s);
    assert.equal(s, "\\[Claim airdrop\\]\\(https://phish.example\\) \\*\\*now\\*\\* \\<@&123\\> \\# big");
  });
});

describe("connect-time destination enforcement", () => {
  // A plain TCP listener on loopback records every connection. The TLS
  // handshake then fails (it is not a TLS server), which is fine: the question
  // is only whether a socket was opened, and to which address.
  let server: Server;
  let port: number;
  let connections: string[];

  before(async () => {
    server = createServer((socket) => {
      connections.push(String(socket.localAddress));
      socket.destroy();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;
  });
  after(() => server.close());
  beforeEach(() => (connections = []));

  const onlyLoopback = (ip: string) => ip === "127.0.0.1";

  it("connects to the address the policy checked", async () => {
    const f = guardedFetch({ resolve: resolveTo("127.0.0.1"), allow: onlyLoopback });
    await assert.rejects(f(`https://hook.test:${port}/x`, { method: "POST", body: "{}" }));
    assert.deepEqual(connections, ["127.0.0.1"], "one connection, to the checked address");
  });

  it("never connects when the answer includes a blocked address", async () => {
    const f = guardedFetch({ resolve: resolveTo("127.0.0.1") });
    const err = await f(`https://hook.test:${port}/x`, { method: "POST", body: "{}" }).catch((e: unknown) => e);
    assert.ok(err instanceof PermanentError, String(err));
    assert.deepEqual(connections, []);
  });

  it("a DNS answer that changes after the delivery check (rebinding) is checked again at connect time", async () => {
    let calls = 0;
    const rebinding = async () => (++calls === 1 ? ["93.184.216.34"] : ["127.0.0.1"]);
    const client = new WebhookClient(undefined, async () => {}, rebinding);
    const err = await client.post(`https://hook.test:${port}/x`, {}, "e1").catch((e: unknown) => e);
    assert.equal(calls, 2, "the pre-check and the socket's own lookup");
    assert.ok(err instanceof PermanentError, String(err));
    assert.deepEqual(connections, [], "the rebound address was never connected to");
  });

  it("an IP-literal host is checked before the request", async () => {
    const f = guardedFetch({ resolve: resolveTo("93.184.216.34") });
    const err = await f(`https://127.0.0.1:${port}/x`, { method: "POST", body: "{}" }).catch((e: unknown) => e);
    assert.ok(err instanceof PermanentError);
    assert.deepEqual(connections, []);
  });

  it("the lookup hands the socket only checked addresses, in the family asked for", async () => {
    const lookup = guardedLookup(resolveTo("93.184.216.34", "2606:2800:220:1::1"), (ip) => !isBlockedAddress(ip));
    const all = await new Promise((r) => lookup("x.test", { all: true }, (_e, a) => r(a)));
    assert.deepEqual(all, [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1::1", family: 6 },
    ]);
    const v6 = await new Promise((r) => lookup("x.test", { family: 6 }, (_e, a, f) => r([a, f])));
    assert.deepEqual(v6, ["2606:2800:220:1::1", 6]);
  });

  it("a lookup that does not answer fails retryably within the DNS bound", async () => {
    const never = () => new Promise<string[]>(() => undefined);
    const started = Date.now();
    const err = await assertPublicWebhook("https://slow.test/x", never).catch((e: unknown) => e);
    assert.ok(err instanceof RetryableError);
    assert.match((err as Error).message, /ETIMEOUT/);
    assert.ok(Date.now() - started < 3000);
  });
});
