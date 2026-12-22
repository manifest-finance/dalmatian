import assert from "node:assert/strict";
import { MCP_CONFIG, startMcpServer, type McpTestServer } from "../support/mcp.js";

describe("start page", () => {
  let s: McpTestServer;
  // One server for all: these tests only read.
  before(async () => {
    s = await startMcpServer();
  });
  after(() => s.close());

  it("serves Markdown to anyone, with no sign-in", async () => {
    const res = await fetch(`${s.url}/start.md`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.match(await res.text(), /^# Set up Dalmatian\n/);
  });

  it("fills every placeholder from the configuration", async () => {
    const text = await (await fetch(`${s.url}/start.md`)).text();
    assert.ok(!text.includes("{{"), "a placeholder was left unfilled");
    assert.ok(!text.includes("LOOKOUT_"), "the page names a variable the dalmatian command does not read");
    assert.ok(text.includes(`${MCP_CONFIG.publicUrl}/connect`));
    assert.ok(text.includes(`${MCP_CONFIG.publicUrl}/mcp`));
  });

  it("asks for no configuration and no repository access, which the public command does not need", async () => {
    const text = await (await fetch(`${s.url}/start.md`)).text();
    assert.ok(!/DALMATIAN_\w+=/.test(text), "the page sets a variable for the command");
    assert.ok(!text.includes("is not set"), "the page names an error the command does not give");
    assert.ok(!text.includes(MCP_CONFIG.workosClientId), "the page prints the client id");
    assert.ok(!text.includes("read access"), "the page asks for access to a public repository");
  });

  it("installs the skills somewhere that lasts: for all projects by default, or in the project's root", async () => {
    const text = await (await fetch(`${s.url}/start.md`)).text();
    const installs = [...text.matchAll(/^ *npx .*skills@.* add .*$/gm)].map(([line]) => line.trim());
    assert.equal(installs.length, 2);
    assert.equal(installs[0], `${installs[1]} --global`, "the two choices differ by more than --global");
    assert.match(text, /\*\*All their projects\*\* \(the default\)/);
    assert.match(text, /\*\*This project only\*\*: run it in the project's root/);
    assert.ok(text.includes("Never install in a temporary or scratch directory"));
  });

  it("names the configured API and sign-in addresses as the official service", async () => {
    const text = await (await fetch(`${s.url}/start.md`)).text();
    assert.ok(
      text.includes(`its API is at ${MCP_CONFIG.publicUrl} and its sign-in pages are at ${MCP_CONFIG.authkitDomain}.`),
    );
  });

  it("no longer explains away the word staging, which the official addresses do not contain", async () => {
    const text = await (await fetch(`${s.url}/start.md`)).text();
    assert.ok(!/staging/i.test(text), "the page still mentions staging");
  });

  it("tells an agent to open an account with dalmatian signup and to say how to claim it", async () => {
    const text = await (await fetch(`${s.url}/start.md`)).text();
    assert.ok(text.includes("`dalmatian signup`"));
    assert.ok(text.includes("`dalmatian claim`"));
    assert.ok(
      text.includes("Do not run `dalmatian signup` on your own"),
      "the guard against signing up an existing user is gone",
    );
    const track2 = text.indexOf("## Track 2");
    assert.ok(track2 > 0);
    assert.ok(text.indexOf("`dalmatian signup`") < track2, "the sign-up sentence is not in Track 1");
    assert.ok(
      text.includes("- On Track 1, an account opened without sign-in"),
      "the claim rule is not scoped to Track 1",
    );
    assert.ok(!/lkt_|https:\/\/hooks\./.test(text), "the page carries a secret-shaped value");
  });

  it("names only tools the endpoint offers", async () => {
    const text = await (await fetch(`${s.url}/start.md`)).text();
    const { body } = await s.rpc("tools/list");
    const offered = body.result.tools.map((t: { name: string }) => t.name);
    // Every lower-case snake_case word in backticks on the page is taken for a tool name.
    const named = [...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1]);
    assert.ok(named.includes("get_guide"));
    for (const name of named) assert.ok(offered.includes(name), `${name} is not a tool`);
  });

  it("answers only GET", async () => {
    const res = await fetch(`${s.url}/start.md`, { method: "POST" });
    assert.notEqual(res.status, 200);
    assert.notEqual(res.headers.get("content-type"), "text/markdown; charset=utf-8");
  });

  it("serves llms.txt to anyone, pointing at the start page", async () => {
    const res = await fetch(`${s.url}/llms.txt`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
    const text = await res.text();
    assert.match(text, /^# Dalmatian\n/);
    assert.ok(text.includes(`${MCP_CONFIG.publicUrl}/start.md`));
  });

  it("sends /get-started.md, the marketing page's name, to the one start page", async () => {
    const res = await fetch(`${s.url}/get-started.md`, { redirect: "manual" });
    assert.equal(res.status, 301);
    assert.equal(res.headers.get("location"), `${MCP_CONFIG.publicUrl}/start.md`);
  });

  it("logs the request by its route", async () => {
    await fetch(`${s.url}/start.md`);
    const line = s.logs.find((l) => l.msg === "request" && l.fields?.route === "/start.md");
    assert.equal(line?.fields?.status, 200);
  });
});
