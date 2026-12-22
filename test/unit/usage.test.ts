// Usage attribution: the allowlisted labels, the per-request log line the daily rollup reads,
// and the two EMF metrics, which never carry a team.
import assert from "node:assert/strict";
import { createApp } from "../../src/app.js";
import type { Gauge } from "../../src/metrics.js";
import { CLI_COMMANDS, CLI_VERSIONS, MCP_TOOLS, usageLabels } from "../../src/usage/labels.js";
import { startMcpServer } from "../support/mcp.js";
import { startTestServer, type TestServer } from "../support/server.js";

describe("usage: labels", () => {
  it("keeps a released CLI's major.minor, buckets other CLI versions, and counts anything else as other", () => {
    const h = (client?: string) =>
      usageLabels(client === undefined ? {} : { "dalmatian-client": client }, false).client;
    assert.equal(h("cli/0.1.0"), "cli/0.1");
    assert.equal(h("cli/0.1.7-beta.1"), "cli/0.1");
    assert.equal(h("cli/0.2.7"), "cli/other");
    assert.equal(h("cli/9999.9999.0"), "cli/other");
    assert.equal(h("curl/8.0"), "other");
    assert.equal(h("cli/x"), "other");
    assert.equal(h(undefined), "unknown");
  });

  it("passes only allowlisted commands and skills", () => {
    assert.deepEqual(
      usageLabels(
        { "dalmatian-client": "cli/0.1.0", "dalmatian-command": "token issue", "dalmatian-skill": "dalmatian-monitor" },
        false,
      ),
      { client: "cli/0.1", command: "token issue", skill: "dalmatian-monitor" },
    );
    assert.deepEqual(
      usageLabels(
        { "dalmatian-client": "cli/0.1.0", "dalmatian-command": "rm -rf /", "dalmatian-skill": "my-own-skill" },
        false,
      ),
      { client: "cli/0.1", command: "other", skill: "other" },
    );
    assert.deepEqual(usageLabels({ "dalmatian-client": "cli/0.1.0" }, false), {
      client: "cli/0.1",
      command: "none",
      skill: "none",
    });
  });

  it("counts a CLI from before the rename under the new names", () => {
    assert.deepEqual(
      usageLabels(
        { "lookout-client": "cli/0.1.0", "lookout-command": "apply", "lookout-skill": "lookout-monitor" },
        false,
      ),
      { client: "cli/0.1", command: "apply", skill: "dalmatian-monitor" },
    );
  });

  it("admits a bounded set of client labels whatever version a caller sends", () => {
    const seen = new Set<string>();
    for (let major = 0; major < 50; major++) {
      for (let minor = 0; minor < 50; minor++) {
        seen.add(usageLabels({ "dalmatian-client": `cli/${major}.${minor}.0` }, false).client);
      }
    }
    assert.deepEqual([...seen].sort(), [...[...CLI_VERSIONS].map((v) => `cli/${v}`), "cli/other"].sort());
  });

  it("attributes mcp only in process: an HTTP caller cannot claim it", () => {
    assert.deepEqual(usageLabels({ "dalmatian-command": "plan_change" }, true), {
      client: "mcp",
      command: "plan_change",
      skill: "none",
    });
    assert.equal(usageLabels({ "dalmatian-client": "mcp", "dalmatian-command": "plan_change" }, false).client, "other");
    assert.equal(
      usageLabels({ "dalmatian-client": "mcp", "dalmatian-command": "plan_change" }, false).command,
      "other",
    );
  });

  it("allowlists the CLI's commands and the MCP server's tools", () => {
    for (const c of [
      "plan",
      "apply",
      "pull",
      "status",
      "alerts",
      "feedback",
      "token issue",
      "team join",
      "upgrade status",
      "signup",
      "claim",
      "plans",
    ]) {
      assert.ok(CLI_COMMANDS.has(c), c);
    }
    for (const t of [
      "get_guide",
      "get_status",
      "connect_channel",
      "plan_change",
      "apply_change",
      "send_feedback",
      "record_gap",
    ]) {
      assert.ok(MCP_TOOLS.has(t), t);
    }
  });
});

describe("usage: the request line and metrics", () => {
  type Line = { msg: string; fields?: Record<string, unknown> };
  type Point = { name: string; dims: Record<string, string> };
  let srv: TestServer;
  let lines: Line[];
  let points: Point[];

  beforeEach(async () => {
    lines = [];
    points = [];
    const gauge: Gauge = (name, dims) => points.push({ name, dims });
    srv = await startTestServer({
      wrap: (deps) =>
        createApp({
          ...deps,
          gauge,
          logger: {
            info: (msg, fields) => lines.push({ msg, fields }),
            error: (msg, fields) => lines.push({ msg, fields }),
          },
        }),
    });
  });
  afterEach(async () => {
    await srv.close();
  });

  const call = (path: string, headers: Record<string, string> = {}, token = "test-token") =>
    fetch(srv.url + path, { headers: { authorization: `Bearer ${token}`, ...headers } }).then((r) => r.status);
  const requestLine = () => lines.filter((l) => l.msg === "request").at(-1)!.fields!;

  it("logs the team, the principal and the labels, and meters them without the team", async () => {
    const headers = {
      "dalmatian-client": "cli/0.1.0",
      "dalmatian-command": "status",
      "dalmatian-skill": "dalmatian-tune",
    };
    assert.equal(await call("/v1/teams/acme/status", headers), 200);
    assert.deepEqual(
      { ...requestLine(), ms: 0 },
      {
        method: "GET",
        route: "/v1/teams/{team}/status",
        status: 200,
        ms: 0,
        team: "acme",
        principal: "user",
        client: "cli/0.1",
        command: "status",
        skill: "dalmatian-tune",
      },
    );
    assert.deepEqual(points.slice(-2), [
      { name: "ApiRequests", dims: { Route: "GET /v1/teams/{team}/status", Client: "cli/0.1", StatusClass: "2xx" } },
      { name: "ClientCommands", dims: { Client: "cli/0.1", Command: "status", Skill: "dalmatian-tune" } },
    ]);
  });

  it("never attributes a team the caller was not shown to belong to", async () => {
    assert.equal(await call("/v1/teams/globex/status"), 404);
    assert.equal(requestLine().team, undefined);
    assert.equal(await call("/v1/teams/acme/status", {}, "no-such-token"), 401);
    assert.equal(requestLine().team, undefined);
    assert.equal(requestLine().principal, undefined);
  });

  it("does not attribute a team before membership is checked, even when the request fails earlier", async () => {
    // A body that is not JSON is refused before the route resolves the team, so the slug is never shown to be the
    // caller's: an existing team and one that does not exist are both left out of the line.
    for (const slug of ["acme", "no-such-team"]) {
      const status = await fetch(srv.url + `/v1/teams/${slug}/plan`, {
        method: "POST",
        headers: { authorization: "Bearer test-token", "content-type": "application/json" },
        body: "{not json",
      }).then((r) => r.status);
      assert.equal(status, 422);
      assert.equal(requestLine().team, undefined, slug);
      assert.equal(requestLine().principal, "user");
    }
  });

  it("attributes a member's refused request to the team it resolved", async () => {
    // Membership is established before the body is validated, so a validation error is still usage of that team.
    const status = await fetch(srv.url + "/v1/teams/acme/plan", {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ monitors: "not a list" }),
    }).then((r) => r.status);
    assert.equal(status, 422);
    assert.equal(requestLine().team, "acme");
  });

  it("meters an unknown method under a fixed label", async () => {
    const status = await fetch(srv.url + "/v1/teams/acme/status", {
      method: "PROPFIND",
      headers: { authorization: "Bearer test-token" },
    }).then((r) => r.status);
    assert.equal(status, 404);
    assert.equal(requestLine().method, "OTHER");
    assert.deepEqual(points.at(-2), {
      name: "ApiRequests",
      dims: { Route: "OTHER (unmatched)", Client: "unknown", StatusClass: "4xx" },
    });
  });

  it("counts a request with no headers as client unknown, and never fails it", async () => {
    assert.equal(await call("/v1/me"), 200);
    assert.deepEqual(
      [requestLine().client, requestLine().command, requestLine().skill, requestLine().team],
      ["unknown", "none", "none", undefined],
    );
  });

  it("names a team token as team-token, never by its id", async () => {
    const issued = await fetch(srv.url + "/v1/teams/acme/tokens", {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ name: "ci" }),
    }).then((r) => r.json());
    assert.equal(await call("/v1/teams/acme/status", {}, issued.token), 200);
    assert.equal(requestLine().principal, "team-token");
    assert.ok(!JSON.stringify(requestLine()).includes(issued.id));
  });

  it("puts nothing a caller typed into the line except through the allowlists", async () => {
    await call("/v1/teams/acme/status?secret=hunter2", {
      "dalmatian-command": "hunter2",
      "dalmatian-skill": "hunter2",
      "dalmatian-client": "hunter2",
    });
    assert.ok(!JSON.stringify(requestLine()).includes("hunter2"));
    assert.ok(!JSON.stringify(points.slice(-2)).includes("hunter2"));
  });
});

describe("usage: MCP tool calls", () => {
  it("attributes the routes a tool calls to client mcp and the tool's name", async () => {
    const srv = await startMcpServer();
    try {
      const r = await srv.callTool("get_status", { team: "acme" });
      assert.equal(r.isError, false, JSON.stringify(r.data));
      const line = srv.logs.filter((l) => l.msg === "request" && l.fields?.route === "/v1/teams/{team}/status").at(-1);
      assert.ok(line, "the tool's route call is logged");
      assert.deepEqual(
        [line.fields!.client, line.fields!.command, line.fields!.principal, line.fields!.team],
        ["mcp", "get_status", "mcp", "acme"],
      );
    } finally {
      await srv.close();
    }
  });
});
