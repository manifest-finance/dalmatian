// Request validation beyond the mock: envelope schemas, size limits and the
// tightened monitor rules. Each case is refused before anything is stored.
import assert from "node:assert/strict";
import { assertMatchesContract } from "../../src/contract/openapi.js";
import { MAX_BODY_BYTES } from "../../src/app.js";
import { MAX_CHANNELS_PER_TEAM, MAX_MONITOR_SET_BYTES } from "../../src/domain/limits.js";
import { LIMITS } from "../../src/domain/monitors.js";
import { MAX_MONITORS_PER_REQUEST } from "../../src/domain/requests.js";
import { startTestServer, type TestServer } from "../support/server.js";

const T = "/v1/teams/{team}";
const M = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  network: "ethereum_mainnet",
  address: "0x0000000000000000000000000000000000000001",
  events: ["event Upgraded(address indexed implementation)"],
  expression: null,
  severity: "HIGH",
  channels: ["security"],
  enabled: true,
  ...extra,
});
const ADDR = (n: number) => "0x" + n.toString(16).padStart(40, "0");

describe("request validation", () => {
  let srv: TestServer;
  beforeEach(async () => {
    srv = await startTestServer();
  });
  afterEach(async () => {
    await srv.close();
  });

  async function call(
    method: string,
    path: string,
    template: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    const res = await fetch(srv.url + path, {
      method,
      headers: { authorization: "Bearer test-token", ...headers },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await res.text();
    const parsed = text ? JSON.parse(text) : undefined;
    if (template) assertMatchesContract(method, template, res.status, parsed);
    return { status: res.status, body: parsed };
  }
  const plan = (body: unknown) => call("POST", "/v1/teams/acme/plan", `${T}/plan`, body);
  const apply = (body: unknown, rev = 0) =>
    call("PUT", "/v1/teams/acme/monitors", `${T}/monitors`, body, { "if-match": `"${rev}"` });
  const refused = (r: { status: number; body: any }, what: string) => {
    assert.equal(r.status, 422, what);
    assert.equal(r.body.error.code, "validation_failed", what);
  };

  describe("plan envelope", () => {
    const ok = { base_revision: 0, monitors: [M("A")], lookback: "7d" };
    const cases: [string, unknown][] = [
      ["missing body", undefined],
      ["not JSON", "{nope"],
      ["array body", []],
      ["missing lookback", { base_revision: 0, monitors: [] }],
      ["lookback not a duration", { ...ok, lookback: "soon" }],
      ["lookback zero", { ...ok, lookback: "0d" }],
      ["negative revision", { ...ok, base_revision: -1 }],
      ["fractional revision", { ...ok, base_revision: 0.5 }],
      ["monitors not an array", { ...ok, monitors: {} }],
      ["a monitor that is not an object", { ...ok, monitors: ["A"] }],
      ["unknown key", { ...ok, extra: true }],
    ];
    for (const [what, body] of cases) it(`refuses ${what}`, async () => refused(await plan(body), what));

    it(`refuses more than ${MAX_MONITORS_PER_REQUEST} monitors`, async () => {
      const many = Array.from({ length: MAX_MONITORS_PER_REQUEST + 1 }, (_, i) => M(`m${i}`));
      refused(await plan({ ...ok, monitors: many }), "too many");
    });

    it("accepts the CLI's shape", async () => {
      assert.equal((await plan(ok)).status, 200);
    });
  });

  describe("apply envelope", () => {
    it("still answers stale_revision first", async () => {
      const r = await apply({ junk: true }, 5);
      assert.equal(r.body.error.code, "stale_revision");
    });
    for (const [what, body] of [
      ["missing prune", { plan_id: "x", monitors: [] }],
      ["prune not boolean", { plan_id: "x", monitors: [], prune: "yes" }],
      ["empty plan_id", { plan_id: "", monitors: [], prune: false }],
      ["numeric plan_id", { plan_id: 1, monitors: [], prune: false }],
    ] as const) {
      it(`refuses ${what} after the revision check`, async () => refused(await apply(body), what));
    }
    it("deeply nested monitor input keeps plan_required and validation_failed, not a 500", async () => {
      // Under the 1 MiB body cap, JSON.parse accepts nesting 200,000 deep; hashing it must not recurse that far.
      const d = 200_000;
      const deep = `{"name":"A","x":${"[".repeat(d)}${"]".repeat(d)}}`;
      // A real plan for this caller, team and revision, so apply reaches the list hash.
      const issued = await plan({ base_revision: 0, monitors: [M("A")], lookback: "7d" });
      const put = await call(
        "PUT",
        "/v1/teams/acme/monitors",
        `${T}/monitors`,
        `{"plan_id":"${issued.body.plan_id}","monitors":[${deep}],"prune":false}`,
        { "if-match": '"0"' },
      );
      assert.equal(put.body.error.code, "plan_required");
      const p = await plan(`{"base_revision":0,"monitors":[${deep}],"lookback":"7d"}`);
      refused(p, "plan of a deeply nested monitor");
    });
    it("an expired plan is plan_required", async () => {
      let now = Date.now();
      const timed = await startTestServer({ planTtlMs: 1000, now: () => now });
      try {
        const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
          fetch(timed.url + path, {
            method: path.endsWith("/plan") ? "POST" : "PUT",
            headers: { authorization: "Bearer test-token", ...headers },
            body: JSON.stringify(body),
          }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
        const p = await post("/v1/teams/acme/plan", { base_revision: 0, monitors: [M("A")], lookback: "1d" });
        now += 1001;
        const a = await post(
          "/v1/teams/acme/monitors",
          { plan_id: p.body.plan_id, monitors: [M("A")], prune: false },
          { "if-match": '"0"' },
        );
        assert.equal(a.status, 409);
        assert.equal(a.body.error.code, "plan_required");
      } finally {
        await timed.close();
      }
    });
  });

  describe("channel body", () => {
    const ch = (body: unknown) => call("POST", "/v1/teams/acme/channels", `${T}/channels`, body);
    for (const [what, body] of [
      ["a plain-http secret", { name: "a", type: "slack", secret: "http://hooks.example/a" }],
      ["a secret that is not a URL", { name: "a", type: "slack", secret: "token" }],
      ["a name with spaces", { name: "my channel", type: "slack", secret: "https://h.example/a" }],
      ["a name over 64 characters", { name: "a".repeat(65), type: "slack", secret: "https://h.example/a" }],
      ["an unknown key", { name: "a", type: "slack", secret: "https://h.example/a", url: "x" }],
      ["a missing secret", { name: "a", type: "slack" }],
      ["an https URL with no host", { name: "a", type: "slack", secret: "https://?x" }],
      ["an https URL with only a fragment", { name: "a", type: "slack", secret: "https://#x" }],
      ["a secret with a space", { name: "a", type: "slack", secret: "https://h.example/a b" }],
      ["a non-ASCII secret", { name: "a", type: "slack", secret: "https://h.example/\u00e4" }],
    ] as const) {
      it(`refuses ${what}`, async () => refused(await ch(body), what));
    }
    // The alert path's destination policy, applied at creation on the URL alone.
    for (const [what, body] of [
      [
        "a discord channel on another host",
        { name: "a", type: "discord", secret: "https://evil.example/api/webhooks/1/t" },
      ],
      ["a discord URL that is not a webhook", { name: "a", type: "discord", secret: "https://discord.com/api/v10/x" }],
      ["a slack channel on another host", { name: "a", type: "slack", secret: "https://hooks.example/services/T/B/x" }],
      ["a webhook naming localhost", { name: "a", type: "webhook", secret: "https://localhost/hook" }],
      ["a webhook naming an internal host", { name: "a", type: "webhook", secret: "https://db.internal/hook" }],
      ["a webhook at a private address", { name: "a", type: "webhook", secret: "https://10.0.0.5/hook" }],
      ["a webhook at the metadata address", { name: "a", type: "webhook", secret: "https://169.254.169.254/x" }],
      ["a webhook at loopback IPv6", { name: "a", type: "webhook", secret: "https://[::1]/hook" }],
      ["a webhook with credentials", { name: "a", type: "webhook", secret: "https://u:p@hooks.example/x" }],
    ] as const) {
      it(`refuses ${what}`, async () => {
        const r = await ch(body);
        refused(r, what);
        assert.ok(!JSON.stringify(r.body).includes(body.secret), "the secret is not echoed");
      });
    }
    it("accepts provider webhooks and a public generic webhook", async () => {
      for (const [name, type, secret] of [
        ["d", "discord", "https://discord.com/api/webhooks/1/tok"],
        ["s", "slack", "https://hooks.slack.com/services/T/B/x"],
        ["w", "webhook", "https://hooks.example/lookout"],
      ]) {
        assert.equal((await ch({ name, type, secret })).status, 201, type);
      }
    });
    it("never echoes the secret in an error", async () => {
      const r = await ch({ name: "a", type: "slack", secret: "not-a-url-but-secret" });
      assert.ok(!JSON.stringify(r.body).includes("not-a-url-but-secret"));
      const h = await ch({ name: "a", type: "slack", secret: "https://?hostless-secret" });
      refused(h, "hostless");
      assert.ok(!JSON.stringify(h.body).includes("hostless-secret"));
    });
    it(`a team holds at most ${MAX_CHANNELS_PER_TEAM} channels`, async () => {
      // acme starts with the seeded security channel.
      for (let i = 1; i < MAX_CHANNELS_PER_TEAM; i++) {
        assert.equal(
          (await ch({ name: `c${i}`, type: "slack", secret: "https://hooks.slack.com/services/T/B/a" })).status,
          201,
        );
      }
      const r = await ch({ name: "one-more", type: "slack", secret: "https://hooks.slack.com/services/T/B/a" });
      refused(r, "over the cap");
      assert.match(r.body.error.message, /at most 25 channels/);
      assert.equal(srv.team("acme").channels.length, MAX_CHANNELS_PER_TEAM);
    });
  });

  describe("tightened monitor rules", () => {
    const field = async (extra: Record<string, unknown>, f: string) => {
      const r = await plan({ base_revision: 0, monitors: [M("A", extra)], lookback: "7d" });
      refused(r, JSON.stringify(extra).slice(0, 80));
      assert.ok(
        r.body.error.details.errors.some((e: any) => e.field === f),
        `${f}: ${JSON.stringify(r.body.error.details.errors)}`,
      );
    };
    it("name length, control characters and padding", async () => {
      await field({ name: "a".repeat(LIMITS.nameLength + 1) }, "name");
      await field({ name: "bad\nname" }, "name");
      await field({ name: " padded" }, "name");
    });
    it("event count and length", async () => {
      await field({ events: Array.from({ length: LIMITS.events + 1 }, (_, i) => `event E${i}()`) }, "events");
      await field({ events: [`event E(${"uint256 a,".repeat(60)})`] }, "events");
    });
    it("blank or oversized expressions", async () => {
      await field({ expression: "  " }, "expression");
      await field({ expression: "a".repeat(LIMITS.expressionLength + 1) }, "expression");
    });
    it("non-string events or channels are refused, not a 500", async () => {
      // Sorting coerced each element to a string first, which throws for this object.
      await field({ events: [{ toString: 1 }, { a: 1 }] }, "events");
      await field({ channels: [{ toString: 1 }, { a: 1 }] }, "channels");
    });
    it("a rate_limit amount is at most 78 digits", async () => {
      const rl = { type: "rate_limit", direction: "mint", decimals: 18, window_seconds: 60 };
      await field({ check: { ...rl, limit: "1".repeat(LIMITS.amountLength + 1) } }, "check");
      const events = ["event Transfer(address indexed from, address indexed to, uint256 value)"];
      const r = await plan({
        base_revision: 0,
        monitors: [M("A", { events, check: { ...rl, limit: "1".repeat(LIMITS.amountLength) } })],
        lookback: "7d",
      });
      assert.equal(r.status, 200);
    });
    it("plan and apply refuse alike a set too large to store", async () => {
      // Valid monitors whose multi-byte events push the stored set past the cap.
      const events = Array.from({ length: LIMITS.events }, (_, i) => `event E${i}(${"\u20ac".repeat(500)})`);
      const n = Math.ceil(MAX_MONITOR_SET_BYTES / Buffer.byteLength(JSON.stringify(events))) + 1;
      const big = Array.from({ length: n }, (_, i) => M(`m${i}`, { events }));
      const r = await plan({ base_revision: 0, monitors: big, lookback: "7d" });
      refused(r, "plan of an oversized set");
      assert.match(r.body.error.message, /the most a team can store/);
      // The oversized events are not Solidity, which the size check never learns: it runs before the compile.
      const fits = await plan({ base_revision: 0, monitors: [M("m0"), M("m1")], lookback: "7d" });
      assert.equal(fits.status, 200);
      assert.equal(fits.body.fits, true);
    });
    it("too many addresses times declarations", async () => {
      const addresses = Array.from({ length: 20 }, (_, i) => "0x" + (i + 16).toString(16).padStart(40, "0"));
      const events = (n: number) => Array.from({ length: n }, (_, i) => `event E${i}(uint256 a)`);
      const m = (n: number) => ({ ...M("A", { events: events(n) }), address: undefined, addresses });
      await field(m(13), "addresses");
      const r = await plan({ base_revision: 0, monitors: [m(12)], lookback: "7d" });
      assert.equal(r.status, 200);
    });
    it("too many channels", async () => {
      await field({ channels: Array.from({ length: LIMITS.channels + 1 }, (_, i) => `c${i}`) }, "channels");
    });
    const depeg = {
      type: "depeg",
      pool: ADDR(2),
      token0_decimals: 6,
      token1_decimals: 18,
      warn_band: [0.99, 1.01],
      critical_band: [0.95, 1.05],
      feeds: [ADDR(3), ADDR(4)],
    };
    it("a valid depeg check passes", async () => {
      assert.equal(
        (await plan({ base_revision: 0, monitors: [M("A", { check: depeg })], lookback: "7d" })).status,
        200,
      );
    });
    it("balance checks need an address, an amount and a function with no arguments", async () => {
      const A = "0x" + "cc".repeat(20);
      const min = { type: "balance_below", holder: A, decimals: 6, min: "5000000.5" };
      const reserve = {
        type: "reserve_below",
        holder: A,
        decimals: 6,
        reserve: A,
        reserve_function: "redemptionReserve()",
        reserve_decimals: 6,
        ratio: 0.2,
      };
      const events = ["event Transfer(address indexed from, address indexed to, uint256 value)"];
      for (const check of [min, reserve]) {
        const res = await plan({ base_revision: 0, monitors: [M("A", { events, check })], lookback: "7d" });
        assert.equal(res.status, 200, JSON.stringify(res));
      }
      await field({ events, check: { ...min, holder: "vault" } }, "check");
      await field({ events, check: { ...min, min: "-1" } }, "check");
      await field({ events, check: { ...min, min: 5 } }, "check");
      await field({ events, check: { ...reserve, reserve_function: "balanceOf(address)" } }, "check");
      await field({ events, check: { ...reserve, ratio: 0 } }, "check");
      await field({ events: ["event Paused(address account)"], check: min }, "check");
    });

    it("depeg pool and feeds must be addresses, bands ordered, decimals bounded", async () => {
      await field({ check: { ...depeg, pool: "uniswap" } }, "check");
      await field({ check: { ...depeg, feeds: ["a", "b"] } }, "check");
      await field({ check: { ...depeg, warn_band: [1.01, 0.99] } }, "check");
      await field({ check: { ...depeg, token0_decimals: LIMITS.decimals + 1 } }, "check");
      await field({ check: { type: "supply_change", percent: 0.05, window_seconds: 60, decimals: 256 } }, "check");
    });
  });

  describe("transport", () => {
    it("an oversized body is validation_failed", async () => {
      const big = JSON.stringify({ base_revision: 0, monitors: [], lookback: "7d", pad: "x".repeat(MAX_BODY_BYTES) });
      refused(await plan(big), "oversized");
    });
    it("an unknown route is 404 not_found", async () => {
      const r = await call("GET", "/v1/nope", "");
      assert.equal(r.status, 404);
      assert.equal(r.body.error.code, "not_found");
    });
    it("an If-Match with unbalanced quotes is stale_revision", async () => {
      const body = { plan_id: "x", monitors: [], prune: false };
      const put = (ifMatch: string) =>
        call("PUT", "/v1/teams/acme/monitors", `${T}/monitors`, body, { "if-match": ifMatch });
      // A quoted or a bare revision gets past the revision check to the plan check.
      assert.equal((await put('"0"')).body.error.code, "plan_required");
      assert.equal((await put("0")).body.error.code, "plan_required");
      for (const v of ['"0', '0"', '""0""']) assert.equal((await put(v)).body.error.code, "stale_revision", v);
    });
    it("a malformed percent-encoding in the team is not_found", async () => {
      const r = await call("GET", "/v1/teams/%E0%A4%A/monitors", `${T}/monitors`);
      assert.equal(r.status, 404);
    });
  });
});
