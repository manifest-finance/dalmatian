import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { personalSlug } from "../../src/domain/personal.js";
import { API_SOURCE, ENGINE_SOURCE } from "../../src/mcp/source.js";
import { MCP_CONFIG, startMcpServer, type McpTestServer } from "../support/mcp.js";
import { USERS } from "../support/server.js";

const HOOK = "https://discord.com/api/webhooks/123456789/secret-webhook-token";

/** A browser that keeps its cookies and never follows a redirect by itself. */
class Browser {
  cookies = new Map<string, string>();
  constructor(private readonly s: McpTestServer) {}

  async request(path: string, init: RequestInit = {}) {
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const res = await fetch(this.s.url + path, {
      redirect: "manual",
      ...init,
      headers: { ...(cookie ? { cookie } : {}), ...(init.headers as Record<string, string>) },
    });
    const set = /^([^=]+)=([^;]*)/.exec(res.headers.get("set-cookie") ?? "");
    if (set) this.cookies.set(set[1], set[2]);
    return {
      status: res.status,
      headers: res.headers,
      location: res.headers.get("location") ?? "",
      html: await res.text(),
    };
  }

  /** Opens the link, signs in at WorkOS as `s.workos.user` and returns the callback's answer. */
  async signIn(path: string) {
    const to = new URL((await this.request(path)).location);
    const code = to.searchParams.get("code_challenge")!;
    return this.request(`/connect/callback?${new URLSearchParams({ code, state: to.searchParams.get("state")! })}`);
  }

  submit(path: string, url: string, origin = MCP_CONFIG.publicUrl) {
    const headers = { "content-type": "application/x-www-form-urlencoded", origin };
    return this.request(path, { method: "POST", headers, body: new URLSearchParams({ url }).toString() });
  }
}

describe("channel page", () => {
  let s: McpTestServer;
  let clock = 0;
  beforeEach(async () => {
    clock = 0;
    s = await startMcpServer({ now: () => Date.now() + clock });
  });
  afterEach(() => s.close());

  const link = async (args: Record<string, unknown> = {}, token?: string): Promise<string> => {
    const r = await s.callTool("connect_channel", { team: "acme", name: "alerts", type: "discord", ...args }, token);
    assert.equal(r.isError, false, JSON.stringify(r.data));
    assert.equal(r.data.expires_in_minutes, 15);
    assert.ok(r.data.url.startsWith(`${MCP_CONFIG.publicUrl}/connect/`));
    return new URL(r.data.url).pathname;
  };
  const names = async (token?: string) =>
    (await s.callTool("get_status", {}, token)).data.channels.map((c: { name: string }) => c.name);

  it("serves /connect with the MCP address and no sign-in", async () => {
    const r = await new Browser(s).request("/connect");
    assert.equal(r.status, 200);
    assert.ok(r.html.includes(`${MCP_CONFIG.publicUrl}/mcp`));
    assert.match(r.headers.get("content-type")!, /^text\/html; charset=utf-8/);
  });

  it("opens Claude's own form with the name and this address filled in, in a new tab", async () => {
    const { html } = await new Browser(s).request("/connect");
    // The parameters of Claude's install link for a connector outside its directory.
    const prefilled = (path: string) => {
      const tag = html.match(/<a [^>]*>/g)!.find((a) => a.includes(`href="https://claude.ai${path}?`));
      assert.ok(tag, path);
      assert.match(tag, /target="_blank"/);
      const raw = `connectorName=Dalmatian%20MCP&amp;connectorUrl=${encodeURIComponent(`${MCP_CONFIG.publicUrl}/mcp`)}"`;
      assert.ok(tag.includes(raw), tag);
      const url = new URL(/href="([^"]*)"/.exec(tag)![1].replaceAll("&amp;", "&"));
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        modal: "add-custom-connector",
        connectorName: "Dalmatian MCP",
        connectorUrl: `${MCP_CONFIG.publicUrl}/mcp`,
      });
    };
    prefilled("/customize/connectors");
    prefilled("/admin-settings/connectors");
  });

  it("names the connector, and has the person check that it is on rather than turn it on", async () => {
    const { html } = await new Browser(s).request("/connect");
    const steps = html.match(/<li>.*?<\/li>/g)!;
    // Without the link's values Claude fills the name in after Continue, so the check comes between it and Add.
    assert.match(steps[1], /<b>Continue<\/b>.*name is <b>Dalmatian MCP<\/b>.*<b>Add<\/b>/);
    const last = steps.at(-1)!;
    assert.match(
      last,
      /new chat.*already be on.*<b>\+<\/b>, then <b>Plugins<\/b> if you see it, then <b>Connectors<\/b>/,
    );
    assert.doesNotMatch(last, /turn/i);
  });

  it("sends a member of a Team or Enterprise plan to their own connectors before the steps", async () => {
    const { html } = await new Browser(s).request("/connect");
    const before = html.slice(0, html.indexOf("<ol>"));
    assert.ok(before.includes("On a Claude Team or Enterprise plan"));
    assert.ok(before.includes(`href="https://claude.ai/customize/connectors/yours"`));
    assert.match(before, /start at step 3/);
    assert.match(html.match(/<li>.*?<\/li>/g)![2], /<b>Connect<\/b> and sign in/);
  });

  it("opens every link to another site in a new tab that cannot reach this page, and no link of its own", async () => {
    const path = await link();
    const b = new Browser(s);
    await b.signIn(path);
    s.workos.user = null;
    const failed = await new Browser(s).signIn(path);
    s.workos.user = USERS.solo.id;
    const other = new Browser(s);
    const pages = {
      guide: await b.request("/connect"),
      form: await b.request(path),
      expired: await b.request("/connect/unknown"),
      "wrong account": await other.signIn(path),
      "failed sign-in": failed,
    };
    for (const [name, { html }] of Object.entries(pages)) {
      const links = html.match(/<a [^>]*>/g)!;
      assert.ok(links.length >= 2, name);
      for (const a of links) {
        const newTab = a.includes(' target="_blank" rel="noopener"');
        assert.equal(newTab, a.includes('href="https://'), `${name}: ${a}`);
      }
    }
    assert.ok(pages["wrong account"].html.includes("Use another account"));
    assert.ok(failed.html.includes("Try again"));
  });

  it("links the engine's and the API's source on every page, errors included", async () => {
    for (const path of ["/connect", "/connect/callback", "/connect/unknown"]) {
      const { html } = await new Browser(s).request(path);
      assert.ok(html.includes(`<a href="${ENGINE_SOURCE}" target="_blank" rel="noopener">engine</a> (AGPL-3.0)`), path);
      assert.ok(
        html.includes(`<a href="${API_SOURCE}" target="_blank" rel="noopener">API</a> (PolyForm Shield 1.0.0)`),
        path,
      );
    }
  });

  it("protects every page: not framed, not cached, nothing from other hosts, and an Origin on its form post", async () => {
    for (const path of ["/connect", "/connect/callback", "/connect/unknown"]) {
      const { headers } = await new Browser(s).request(path);
      const csp = headers.get("content-security-policy")!;
      for (const part of ["default-src 'none'", "frame-ancestors 'none'", "form-action 'self'", "base-uri 'none'"]) {
        assert.ok(csp.includes(part), `${path}: ${csp}`);
      }
      assert.ok(!csp.includes("unsafe-inline"));
      assert.equal(headers.get("cache-control"), "no-store");
      assert.equal(headers.get("x-content-type-options"), "nosniff");
      // no-referrer would make browsers send "Origin: null" with the form, and every submit would be refused.
      assert.equal(headers.get("referrer-policy"), "same-origin");
    }
  });

  it("redirects to sign-in and spends nothing, however often the link is opened", async () => {
    const path = await link();
    for (let i = 0; i < 3; i++) {
      const r = await new Browser(s).request(path);
      assert.equal(r.status, 302);
      const to = new URL(r.location);
      assert.equal(to.origin + to.pathname, `${MCP_CONFIG.workosApiUrl}/user_management/authorize`);
      const q = Object.fromEntries(to.searchParams);
      assert.equal(q.client_id, MCP_CONFIG.workosClientId);
      assert.equal(q.provider, "authkit");
      assert.equal(q.response_type, "code");
      assert.equal(q.code_challenge_method, "S256");
      assert.equal(q.redirect_uri, `${MCP_CONFIG.publicUrl}/connect/callback`);
      assert.match(
        r.headers.get("set-cookie")!,
        /^__Host-lookout_connect_[\w-]{43}=[\w-]{43}; Path=\/; Max-Age=900; Secure; HttpOnly; SameSite=Lax$/,
      );
    }
    const b = new Browser(s);
    assert.equal((await b.signIn(path)).location, path);
    assert.equal((await b.request(path)).status, 200);
  });

  it("connects the channel for the person who asked", async () => {
    const path = await link();
    const b = new Browser(s);
    assert.equal((await b.signIn(path)).status, 303);
    const form = await b.request(path);
    for (const text of ["Acme Corp", "alerts", "Discord webhook URL"]) assert.ok(form.html.includes(text), text);
    const done = await b.submit(path, ` ${HOOK}\n`);
    assert.equal(done.status, 200);
    assert.ok(done.html.includes("alerts is connected"));
    assert.deepEqual((await names()).sort(), ["alerts", "security"]);
    const secret = await s.stores.teams.channelSecret("acme", "alerts");
    assert.equal(await s.cipher.decrypt(secret!, { team: "acme", channel: "alerts" }), HOOK);
    assert.deepEqual(Object.keys(s.workos.requests[0].body).sort(), [
      "client_id",
      "code",
      "code_verifier",
      "grant_type",
    ]);
  });

  it("gives a person with no team a channel in their personal team", async () => {
    const token = await s.token({ sub: USERS.solo.id });
    s.workos.user = USERS.solo.id;
    const path = await link({ team: personalSlug(USERS.solo.id) }, token);
    const b = new Browser(s);
    await b.signIn(path);
    assert.ok((await b.submit(path, HOOK)).html.includes("is connected"));
    assert.deepEqual(await names(token), ["alerts"]);
  });

  it("refuses another account, and lets the person switch", async () => {
    const path = await link();
    const b = new Browser(s);
    s.workos.user = USERS.ops.id;
    const r = await b.signIn(path);
    assert.equal(r.status, 403);
    assert.ok(r.html.includes("This link belongs to another account"));
    assert.ok(r.html.includes("open the link in a private window"));
    assert.equal((await b.request(path)).status, 302, "no session was bound");
    assert.equal((await b.submit(path, HOOK)).status, 403);
    const again = new URL((await b.request(`${path}?account=other`)).location);
    assert.equal(again.searchParams.get("max_age"), "0");
    s.workos.user = USERS.dev.id;
    assert.equal((await b.signIn(`${path}?account=other`)).location, path);
  });

  it("refuses a callback that this browser did not start, or that WorkOS rejects", async () => {
    const path = await link();
    const to = new URL((await new Browser(s).request(path)).location);
    const query = new URLSearchParams({
      code: to.searchParams.get("code_challenge")!,
      state: to.searchParams.get("state")!,
    });
    const stranger = new Browser(s);
    assert.equal((await stranger.request(`/connect/callback?${query}`)).status, 400);
    await stranger.request(path);
    assert.equal((await stranger.request(`/connect/callback?${query}`)).status, 400);
    assert.equal(s.workos.requests.length, 0);

    const b = new Browser(s);
    s.workos.user = null;
    const rejected = await b.signIn(path);
    assert.equal(rejected.status, 400);
    assert.ok(rejected.html.includes("Sign-in did not finish"));
    assert.ok(rejected.html.includes(`href="${path}"`));
    const state = new URL((await b.request(path)).location).searchParams.get("state")!;
    const cancelled = await b.request(`/connect/callback?${new URLSearchParams({ error: "access_denied", state })}`);
    assert.ok(cancelled.html.includes("Sign-in did not finish"));
    const reasons = () => s.logs.filter((l) => l.msg === "channel page sign-in refused").map((l) => l.fields);
    assert.deepEqual(reasons(), [{ status: 400 }, { error: "access_denied" }]);
    const odd = new URL((await b.request(path)).location).searchParams.get("state")!;
    await b.request(`/connect/callback?${new URLSearchParams({ error: "Secret Text", state: odd })}`);
    assert.deepEqual(reasons()[2], { error: "unknown" });
    assert.equal((await b.request(path)).status, 302);
  });

  it("asks WorkOS nothing for a made-up link, even with a cookie and state that match", async () => {
    const b = new Browser(s);
    const id = "a".repeat(43);
    const cookie = "b".repeat(43);
    b.cookies.set(`__Host-lookout_connect_${id}`, cookie);
    const state = `${id}.${createHash("sha256").update(`state:${cookie}`).digest("base64url")}`;
    assert.equal((await b.request(`/connect/callback?${new URLSearchParams({ code: "x", state })}`)).status, 404);
    assert.equal(s.workos.requests.length, 0);
  });

  it("keeps two links open in one browser apart", async () => {
    const [first, second] = [await link(), await link({ name: "other" })];
    const b = new Browser(s);
    await b.signIn(first);
    await b.signIn(second);
    for (const path of [first, second]) assert.ok((await b.submit(path, HOOK)).html.includes("is connected"));
    assert.deepEqual((await names()).sort(), ["alerts", "other", "security"]);
  });

  it("refuses a post without this link's session or from another origin", async () => {
    const path = await link();
    const other = await link({ name: "other" });
    const b = new Browser(s);
    assert.equal((await b.submit(path, HOOK)).status, 403);
    await b.signIn(other);
    assert.equal((await b.submit(path, HOOK)).status, 403);
    await b.signIn(path);
    for (const origin of ["https://evil.example", "null"])
      assert.equal((await b.submit(path, HOOK, origin)).status, 403);
    assert.deepEqual(await names(), ["security"]);
    assert.equal((await b.submit(path, HOOK)).status, 200);
  });

  it("says why a URL is rejected, empties the field and keeps the link usable", async () => {
    const cases = {
      discord: "That is not a Discord webhook URL. Copy it from Discord and paste it again.",
      slack: "That is not a Slack webhook URL. Copy it from Slack and paste it again.",
      webhook: "That address cannot receive alerts. Use a public https address.",
    };
    for (const [type, message] of Object.entries(cases)) {
      const path = await link({ name: type, type });
      const b = new Browser(s);
      await b.signIn(path);
      for (const bad of ["", "http://10.0.0.1/secret-path", "https://127.0.0.1/secret-path", "x".repeat(5000)]) {
        const r = await b.submit(path, bad);
        assert.equal(r.status, 422, `${type} ${bad.slice(0, 40)}`);
        assert.ok(r.html.includes(message), type);
        assert.ok(!r.html.includes("secret-path"));
      }
      assert.equal((await b.request(path)).status, 200);
    }
    assert.deepEqual(await names(), ["security"]);
  });

  it("shows a webhook channel's signing key once, when it is connected", async () => {
    const path = await link({ type: "webhook" });
    const b = new Browser(s);
    await b.signIn(path);
    const done = await b.submit(path, "https://hooks.example/alerts");
    assert.match(done.html, /<code>dwk_[\w-]{43}<\/code>/);
    const again = await b.request(path);
    assert.ok(again.html.includes("is connected"));
    assert.ok(!again.html.includes("dwk_"));
    assert.ok(again.html.includes("shown only once"));
  });

  it("still shows the signing key when the link cannot be marked spent", async () => {
    const path = await link({ type: "webhook" });
    const b = new Browser(s);
    await b.signIn(path);
    const { spend } = s.stores.links;
    s.stores.links.spend = async () => {
      throw new Error("down");
    };
    try {
      assert.match((await b.submit(path, "https://hooks.example/alerts")).html, /<code>dwk_[\w-]{43}<\/code>/);
    } finally {
      s.stores.links.spend = spend;
    }
    const retry = await b.submit(path, "https://hooks.example/alerts");
    assert.ok(retry.html.includes("already exists") && retry.html.includes("shown only once"));
  });

  it("shows connected when the same browser retries a spent link, and no longer works to any other", async () => {
    const path = await link();
    const b = new Browser(s);
    await b.signIn(path);
    await b.submit(path, HOOK);
    for (const r of [await b.request(path), await b.submit(path, HOOK)]) assert.ok(r.html.includes("is connected"));
    const other = await new Browser(s).request(path);
    assert.equal(other.status, 404);
    assert.ok(other.html.includes("This link no longer works"));
  });

  it("tells a person whose retry finds the name taken what to do", async () => {
    const path = await link();
    const b = new Browser(s);
    await b.signIn(path);
    const { spend } = s.stores.links;
    s.stores.links.spend = async () => {
      throw new Error("store down");
    };
    assert.equal((await b.submit(path, HOOK)).status, 500);
    s.stores.links.spend = spend;
    const retry = await b.submit(path, HOOK);
    assert.ok(
      retry.html.includes("A channel named alerts already exists. If you just connected it, go back to the chat."),
    );
  });

  it("says so when the team's channels filled up after the link was made", async () => {
    const path = await link();
    const b = new Browser(s);
    await b.signIn(path);
    for (let i = 1; i < 25; i++) await s.stores.teams.addChannel("acme", { name: `c${i}`, type: "slack" }, "ct");
    assert.ok((await b.submit(path, HOOK)).html.includes("a team can have at most 25 channels."));
  });

  it("shows no longer works for an expired or unknown link, also after sign-in", async () => {
    const path = await link();
    const b = new Browser(s);
    await b.signIn(path);
    clock = 15 * 60_000 + 1000;
    for (const r of [
      await b.request(path),
      await b.submit(path, HOOK),
      await b.request(`/connect/${"a".repeat(43)}`),
      await b.request("/connect/nope"),
      await b.request(`/connect/${"a".repeat(2100)}`),
    ]) {
      assert.equal(r.status, 404);
      assert.ok(r.html.includes("This link no longer works"));
    }
    assert.deepEqual(await names(), ["security"]);
  });

  it("never asks the store for an id that no link has", async () => {
    s.stores.links.get = async () => {
      throw new Error("asked");
    };
    for (const id of ["nope", "a".repeat(2100), "%00"]) {
      assert.equal((await new Browser(s).request(`/connect/${id}`)).status, 404, id.slice(0, 10));
    }
  });

  it("escapes the team's name", async () => {
    s.team("acme").name = `<img src=x onerror="alert(1)">`;
    const path = await link();
    const b = new Browser(s);
    await b.signIn(path);
    const { html } = await b.request(path);
    assert.ok(!html.includes("<img src=x"));
    assert.ok(html.includes("&lt;img src=x"));
  });

  it("never puts the webhook URL, a code, a token or the cookie in a log line, page or address", async () => {
    const path = await link();
    const b = new Browser(s);
    const seen: string[] = [];
    const keep = (r: { html: string; location: string }) => seen.push(r.html.replace(/base64,[^)]*/g, ""), r.location);
    keep(await b.signIn(path));
    keep(await b.request(path));
    keep(await b.submit(path, `${HOOK}?bad host`));
    keep(await b.submit(path, HOOK));
    const { code, code_verifier } = s.workos.requests[0].body;
    const all = JSON.stringify(s.logs) + seen.join("\n");
    for (const secret of [
      "secret-webhook-token",
      code,
      code_verifier,
      "refresh-secret",
      ...b.cookies.values(),
      "eyJ",
    ]) {
      assert.ok(!all.includes(secret), secret);
    }
    assert.ok(s.logs.some((l) => l.fields?.route === "/connect/{id}"));
  });

  it("refuses connect_channel for a name in use, a bad name, another team and a full team", async () => {
    const code = async (args: Record<string, unknown>) =>
      (await s.callTool("connect_channel", { team: "acme", name: "alerts", type: "discord", ...args })).data.error.code;
    assert.equal(await code({ name: "security" }), "validation_failed");
    assert.equal(await code({ name: "no spaces" }), "validation_failed");
    assert.equal(await code({ name: "x".repeat(65) }), "validation_failed");
    assert.equal(await code({ team: "globex" }), "not_found");
    for (let i = 1; i < 25; i++) await s.stores.teams.addChannel("acme", { name: `c${i}`, type: "slack" }, "ct");
    assert.equal(await code({}), "validation_failed");
  });
});
