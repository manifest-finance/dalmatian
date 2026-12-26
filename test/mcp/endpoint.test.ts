import assert from "node:assert/strict";
import { MCP_CONFIG, startMcpServer, type McpTestServer } from "../support/mcp.js";
import { USERS } from "../support/server.js";

const METADATA = "/.well-known/oauth-protected-resource";

describe("MCP endpoint", () => {
  let s: McpTestServer;
  beforeEach(async () => {
    s = await startMcpServer();
  });
  afterEach(() => s.close());

  it("tells an unauthenticated client where to sign in", async () => {
    const r = await s.rpc("tools/list", {}, { token: null });
    assert.equal(r.status, 401);
    const challenge = r.headers.get("www-authenticate") ?? "";
    assert.match(challenge, /^Bearer /);
    assert.ok(challenge.includes(`resource_metadata="${MCP_CONFIG.publicUrl}${METADATA}/mcp"`), challenge);
  });

  it("serves the protected resource metadata with and without the /mcp suffix", async () => {
    for (const path of [METADATA, `${METADATA}/mcp`]) {
      const r = await fetch(s.url + path);
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), {
        resource: `${MCP_CONFIG.publicUrl}/mcp`,
        resource_name: "Dalmatian MCP",
        authorization_servers: [MCP_CONFIG.authkitDomain],
        bearer_methods_supported: ["header"],
      });
    }
  });

  it("refuses every token that was not issued to a person for this endpoint", async () => {
    const issued = await fetch(`${s.url}/v1/teams/acme/tokens`, {
      method: "POST",
      headers: { authorization: `Bearer ${USERS.dev.token}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "ci" }),
    });
    const team = ((await issued.json()) as { token: string }).token;
    assert.match(team, /^lkt_/);
    const refused = {
      "the CLI's": await s.cliToken(),
      "a static": USERS.dev.token,
      "a team": team,
      "another audience's": await s.token({ aud: "https://other.test/mcp" }),
      "the default audience's": await s.token({ aud: MCP_CONFIG.workosClientId }),
      "an agent's": await s.token({ sub_profile: "ai_agent" }),
    };
    for (const [whose, token] of Object.entries(refused)) {
      assert.equal((await s.rpc("tools/list", {}, { token })).status, 401, `${whose} token`);
    }
    assert.equal((await s.rpc("tools/list")).status, 200);
  });

  it("refuses an MCP token on /v1, where the CLI's token still works", async () => {
    const me = async (token: string) =>
      (await fetch(`${s.url}/v1/me`, { headers: { authorization: `Bearer ${token}` } })).status;
    assert.equal(await me(await s.token()), 401);
    assert.equal(await me(await s.cliToken()), 200);
  });

  it("serves clients of both protocol generations", async () => {
    const authorization = `Bearer ${await s.token()}`;
    const legacy = async (body: object) => {
      const r = await fetch(`${s.url}/mcp`, {
        method: "POST",
        headers: { authorization, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
      });
      assert.equal(r.status, 200);
      const data = /^data: (.*)$/m.exec(await r.text());
      return JSON.parse(data![1]).result;
    };
    const init = await legacy({
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    });
    assert.equal(init.protocolVersion, "2025-11-25");
    assert.equal(init.serverInfo.title, "Dalmatian MCP");
    const old = await legacy({ method: "tools/list", params: {} });
    const modern = (await s.rpc("tools/list")).body.result;
    assert.deepEqual(
      old.tools.map((t: { name: string }) => t.name),
      ["get_guide", "get_status", "connect_channel", "plan_change", "apply_change", "send_feedback", "record_gap"],
    );
    assert.deepEqual(old.tools, modern.tools);
  });

  it("refuses a subscription at once instead of holding the stream open", async () => {
    const r = await s.rpc("subscriptions/listen", { notifications: { toolsListChanged: true } });
    assert.equal(r.body.error.code, -32603);
  });

  it("refuses a batch at once: one that cancels its own call would never be answered", async () => {
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_status", arguments: {} } };
    const cancel = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } };
    const r = await fetch(`${s.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await s.token()}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: `\n ${JSON.stringify([call, cancel])}`,
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(r.status, 400);
    assert.equal(((await r.json()) as { error: { code: number } }).error.code, -32600);
  });

  it("does not offer the subscription it refuses", async () => {
    const r = await s.rpc("server/discover");
    assert.equal(r.body.result.capabilities.tools.listChanged, false);
  });

  it("logs a request line for every answer, with no header or body in it", async () => {
    await s.rpc("tools/list", {}, { token: null });
    await s.rpc("tools/list");
    const lines = s.logs.filter((l) => l.msg === "request" && l.fields?.route === "/mcp");
    assert.deepEqual(
      lines.map((l) => [l.fields?.method, l.fields?.status]),
      [
        ["POST", 401],
        ["POST", 200],
      ],
    );
    assert.deepEqual(Object.keys(lines[0].fields!).sort(), ["method", "ms", "route", "status"]);
  });

  it("logs why the SDK refused a request", async () => {
    const r = await s.rpc("tools/list", {}, { headers: { "mcp-method": "tools/call" } });
    assert.equal(r.status, 400);
    const line = s.logs.find((l) => l.msg === "mcp handler error");
    assert.equal(line?.fields?.reason, "method-header-mismatch");
    assert.match(String(line?.fields?.at), /^at /);
  });

  it("never logs what a refused request contained", async () => {
    const secret = "webhooks/secret-part";
    const headers = {
      authorization: `Bearer ${await s.token()}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    for (const body of [
      secret,
      `{"a": ${secret}`,
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: secret, params: {} }),
      JSON.stringify({ jsonrpc: secret, id: { [secret]: 1 }, method: "tools/list" }),
    ]) {
      await (await fetch(`${s.url}/mcp`, { method: "POST", headers, body })).text();
    }
    await s.rpc("tools/list", {}, { headers: { "mcp-method": secret, "mcp-name": secret } });
    await s.rpc("tools/call", { name: secret, arguments: { [secret]: secret } });
    await s.rpc("tools/call", { name: "get_status", arguments: { team: 5, [secret]: secret } });
    const logged = s.logs.map((l) => JSON.stringify(l)).filter((l) => l.includes("secret-part"));
    assert.deepEqual(logged, []);
  });

  it("answers only POST", async () => {
    const headers = { authorization: `Bearer ${await s.token()}`, accept: "text/event-stream" };
    for (const method of ["GET", "DELETE"]) {
      const r = await fetch(`${s.url}/mcp`, { method, headers });
      assert.equal(r.status, 405, method);
      assert.equal(r.headers.get("allow"), "POST");
    }
  });

  it("refuses a request from an unknown web origin", async () => {
    const from = async (origin: string) => (await s.rpc("tools/list", {}, { headers: { origin } })).status;
    assert.equal(await from("https://evil.example"), 403);
    assert.equal(await from("null"), 403);
    assert.equal(await from(MCP_CONFIG.publicUrl), 200);
    assert.equal(await from("https://claude.ai"), 200);
  });

  it("lists the caller's teams, and a new person's personal team", async () => {
    const dev = await s.callTool("get_status");
    assert.deepEqual(
      dev.data.teams.map((t: { slug: string }) => t.slug),
      ["acme"],
    );
    const solo = await s.callTool("get_status", {}, await s.token({ sub: USERS.solo.id }));
    assert.equal(solo.isError, false);
    assert.equal(solo.data.teams.length, 1);
    assert.deepEqual(solo.data.teams[0].monitors, { current: 0, limit: 10 });
  });

  it("reaches a team through the token's organization", async () => {
    await s.stores.teams.addMember("globex", "org:org_1");
    const r = await s.callTool("get_status", {}, await s.token({ sub: "user_9", org_id: "org_1" }));
    assert.deepEqual(
      r.data.teams.map((t: { slug: string }) => t.slug),
      ["globex"],
    );
  });

  it("logs the tool, outcome and duration of a call, and never the token", async () => {
    const token = await s.token();
    await s.callTool("get_status", {}, token);
    const line = s.logs.find((l) => l.msg === "mcp");
    assert.deepEqual(Object.keys(line?.fields ?? {}).sort(), ["ms", "outcome", "tool"]);
    assert.equal(line?.fields?.tool, "get_status");
    assert.equal(line?.fields?.outcome, "ok");
    assert.ok(!JSON.stringify(s.logs).includes(token));
  });

  it("reports an unexpected failure as internal, with the detail only in the log", async () => {
    s.stores.teams.listTeams = async () => {
      throw new Error("table-secret-detail");
    };
    const r = await s.callTool("get_status");
    assert.equal(r.isError, true);
    assert.equal(r.data.error.code, "internal");
    assert.ok(!JSON.stringify(r.data).includes("table-secret-detail"));
    assert.ok(JSON.stringify(s.logs).includes("table-secret-detail"));
  });
});
