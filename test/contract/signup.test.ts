// POST /v1/signup: the one unauthenticated write. Its limits (per IP per fixed window, a UTC day by default; total cap) and what the request
// line leaves out are the point. Source IPs come from calling the app directly; the listener is always 127.0.0.1.
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { createApp, MAX_BODY_BYTES, type ApiRequest } from "../../src/app.js";
import { assertMatchesContract } from "../../src/contract/openapi.js";
import { createHash, randomBytes } from "node:crypto";
import { listKey } from "../../src/domain/monitors.js";
import { parseToken, tokenPrincipal } from "../../src/domain/tokens.js";
import {
  DELETE_MS,
  CLAIM_MS,
  UNCLAIMED_CHANNEL_TYPES,
  UNCLAIMED_NO_FUNCTIONS,
  UNCLAIMED_STOPPED,
} from "../../src/domain/unclaimed.js";
import { toApiRequest as fromNodeHttp } from "../../src/http.js";
import { toApiRequest as fromLambda } from "../../src/lambda.js";
import { personalSlug } from "../../src/domain/personal.js";
import { startTestServer, USERS, type TestServer } from "../support/server.js";
import { apply as applyAt, call as callAt, monitor, plan as planAt, put as putAt } from "../support/unclaimed-api.js";

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 11, 10, 0, 0);

describe("POST /v1/signup", () => {
  let clock = T0;
  let mock: TestServer | undefined;
  const start = async (o: Parameters<typeof startTestServer>[0] = {}) =>
    (mock = await startTestServer({ now: () => clock, ...o }));
  beforeEach(() => {
    clock = T0;
  });
  afterEach(async () => {
    await mock?.close();
  });

  const request = (sourceIp?: string, headers: Record<string, string> = {}, body?: string): ApiRequest => ({
    method: "POST",
    path: "/v1/signup",
    query: new URLSearchParams(),
    headers,
    body,
    ...(sourceIp ? { sourceIp } : {}),
  });
  const signup = async (ip?: string, headers?: Record<string, string>) => {
    const res = await mock!.app(request(ip, headers));
    const body = res.body ? JSON.parse(res.body) : undefined;
    assertMatchesContract("POST", "/v1/signup", res.status, body);
    return { status: res.status, body };
  };
  const get = (path: string, token: string) => fetch(mock!.url + path, { headers: { authorization: `Bearer ${token}` } });

  it("opens an unclaimed team and returns a token that sees only that team", async () => {
    await start();
    const { status, body } = await signup("203.0.113.1");
    assert.equal(status, 201);
    assert.equal(body.team.plan, "unclaimed");
    assert.equal(body.team.role, "member");
    assert.equal(body.team.monitors.limit, 3);
    assert.equal(Date.parse(body.team.claim_by), T0 + CLAIM_MS);
    assert.equal(Date.parse(body.team.delete_at), T0 + DELETE_MS);
    assert.match(body.team.slug, /^a-[0-9a-f]{32}$/);

    const me = await get("/v1/me", body.token);
    assert.equal(me.status, 200);
    const teams = ((await me.json()) as { teams: { slug: string }[] }).teams;
    assert.deepEqual(teams.map((t) => t.slug), [body.team.slug]);
    assert.equal((await get("/v1/teams/acme/monitors", body.token)).status, 404);
  });

  it("works over HTTP without a bearer", async () => {
    await start();
    const res = await fetch(mock!.url + "/v1/signup", { method: "POST" });
    assert.equal(res.status, 201);
  });

  it("ignores any body, malformed or oversized, and logs no error", async () => {
    await start({ maxUnclaimedTeams: 4 });
    const big = "x".repeat(MAX_BODY_BYTES + 10);
    for (const [i, body] of ["{", "not json", big].entries()) {
      const res = await mock!.app(request(`203.0.113.${i + 1}`, { "content-type": "application/json" }, body));
      assert.equal(res.status, 201, body.slice(0, 10));
      assertMatchesContract("POST", "/v1/signup", res.status, JSON.parse(res.body!));
    }
    const over = await fetch(mock!.url + "/v1/signup", { method: "POST", body: big });
    assert.equal(over.status, 201, "over HTTP");
    const full = await mock!.app(request("203.0.113.9", {}, "{"));
    assert.equal(full.status, 429, "the cap still answers 429");
    assert.deepEqual(mock!.errors, []);
  });

  it("refuses the fourth sign-up from one IP in a UTC day, not another IP or the next UTC day", async () => {
    await start();
    const nextDay = Date.UTC(2026, 11, 12);
    for (let i = 0; i < 3; i++) assert.equal((await signup("203.0.113.1")).status, 201);
    const fourth = await signup("203.0.113.1");
    assert.equal(fourth.status, 429);
    assert.equal(fourth.body.error.code, "rate_limited");
    assert.equal(fourth.body.error.message, "too many sign-ups (ip limit); try again later");
    assert.equal(fourth.body.error.details.reason, "ip");
    assert.equal((await signup("203.0.113.2")).status, 201);
    // An hour no longer resets it; the last millisecond of the UTC day is still the same window.
    clock += HOUR;
    assert.equal((await signup("203.0.113.1")).status, 429);
    clock = nextDay - 1;
    assert.equal((await signup("203.0.113.1")).status, 429);
    clock = nextDay;
    for (let i = 0; i < 3; i++) assert.equal((await signup("203.0.113.1")).status, 201, `next day, sign-up ${i + 1}`);
    assert.equal((await signup("203.0.113.1")).status, 429);
  });

  it("takes the per-address count and window from its configuration", async () => {
    await start({ signupsPerAddress: 2, signupWindowMs: HOUR });
    assert.equal((await signup("203.0.113.1")).status, 201);
    assert.equal((await signup("203.0.113.1")).status, 201);
    assert.equal((await signup("203.0.113.1")).body.error.details.reason, "ip");
    clock = T0 + HOUR - 1;
    assert.equal((await signup("203.0.113.1")).status, 429);
    clock = T0 + HOUR;
    assert.equal((await signup("203.0.113.1")).status, 201);
  });

  it("refuses past the total cap, and everything when the cap is 0", async () => {
    await start({ maxUnclaimedTeams: 2 });
    assert.equal((await signup("203.0.113.1")).status, 201);
    assert.equal((await signup("203.0.113.2")).status, 201);
    const third = await signup("203.0.113.3");
    assert.equal(third.status, 429);
    assert.equal(third.body.error.details.reason, "cap");
    await mock!.close();
    await start({ maxUnclaimedTeams: 0 });
    const off = await signup("203.0.113.1");
    assert.equal(off.status, 429);
    assert.equal(off.body.error.details.reason, "cap");
    assert.equal([...mock!.stores.teams.teams.keys()].filter((s) => s.startsWith("a-")).length, 0);
  });

  it("logs one warning when the cap is full, naming neither the address nor a token; the IP limit logs none", async () => {
    const warns: { msg: string; fields?: Record<string, unknown> }[] = [];
    await start({
      maxUnclaimedTeams: 3,
      wrap: (deps) =>
        createApp({ ...deps, logger: { ...deps.logger, warn: (msg, fields) => warns.push({ msg, fields }) } }),
    });
    const { body } = await signup("203.0.113.1");
    for (let i = 0; i < 2; i++) assert.equal((await signup("203.0.113.1")).status, 201);
    // Both limits are reached; the IP limit answers, and it is not the signal.
    assert.equal((await signup("203.0.113.1")).body.error.details.reason, "ip");
    assert.equal(warns.length, 0);
    assert.equal((await signup("203.0.113.2")).body.error.details.reason, "cap");
    assert.equal(warns.length, 1);
    assert.equal(warns[0].fields?.reason, "cap");
    const line = JSON.stringify(warns);
    assert.ok(!line.includes("203.0.113.2") && !line.includes(body.token));
  });

  it("refuses a request with no source IP and stores nothing; x-forwarded-for changes nothing", async () => {
    await start();
    const before = mock!.stores.teams.teams.size;
    const none = await signup(undefined, { "x-forwarded-for": "198.51.100.7" });
    assert.equal(none.status, 429);
    assert.equal(none.body.error.details.reason, "ip");
    assert.equal(mock!.stores.teams.teams.size, before);
    for (let i = 0; i < 3; i++) assert.equal((await signup("203.0.113.1", { "x-forwarded-for": `198.51.100.${i}` })).status, 201);
    assert.equal((await signup("203.0.113.1", { "x-forwarded-for": "198.51.100.99" })).status, 429);
  });

  it("keeps the token and the IP out of the request line", async () => {
    await start();
    const { body } = await signup("203.0.113.1");
    const line = JSON.stringify(mock!.requests.at(-1));
    assert.ok(line.includes("/v1/signup"));
    assert.ok(!line.includes(body.token));
    assert.ok(!line.includes("203.0.113.1"));
  });

  it("answers 500 without a token when the store fails", async () => {
    await start();
    mock!.stores.teams.createUnclaimedTeam = async () => {
      throw new Error("boom");
    };
    const res = await mock!.app(request("203.0.113.1"));
    assert.equal(res.status, 500);
    assert.equal(JSON.parse(res.body!).error.code, "internal");
    assert.equal(JSON.parse(res.body!).token, undefined);
  });

  it("POST /v1/teams refuses the unclaimed slug shape, given or derived, and takes other a- slugs", async () => {
    await start();
    const create = (body: unknown) =>
      fetch(mock!.url + "/v1/teams", {
        method: "POST",
        headers: { authorization: "Bearer test-token", "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const hex = "0123456789abcdef".repeat(2);
    for (const body of [{ name: "Team", slug: `a-${hex}` }, { name: `a ${hex}` }]) {
      const res = await create(body);
      assert.equal(res.status, 422, JSON.stringify(body));
      assert.match(((await res.json()) as { error: { message: string } }).error.message, /reserved for unclaimed teams/);
    }
    // Derived from "A Team"; 33 hex characters; 31 hex characters and a letter that is not one.
    for (const [body, slug] of [
      [{ name: "A Team" }, "a-team"],
      [{ name: "Team", slug: `a-${hex}0` }, `a-${hex}0`],
      [{ name: "Team", slug: `a-${hex.slice(0, 31)}g` }, `a-${hex.slice(0, 31)}g`],
    ] as const) {
      const res = await create(body);
      assert.equal(res.status, 201, JSON.stringify(body));
      assert.equal(((await res.json()) as { slug: string }).slug, slug);
    }
  });

  it("transports pass the source address on", () => {
    const event = {
      rawPath: "/v1/signup",
      headers: {},
      isBase64Encoded: false,
      requestContext: { http: { method: "POST", sourceIp: "203.0.113.9" } },
    } as unknown as APIGatewayProxyEventV2;
    assert.equal(fromLambda(event).sourceIp, "203.0.113.9");
    const req = { method: "POST", url: "/v1/signup", headers: {}, socket: { remoteAddress: "203.0.113.8" } };
    assert.equal(fromNodeHttp(req as unknown as IncomingMessage, Buffer.alloc(0)).sourceIp, "203.0.113.8");
  });

  describe("what an unclaimed team may do", () => {
    const call = (method: string, path: string, token: string, body?: unknown, ifMatch?: string) =>
      callAt(mock!.url, method, path, token, body, ifMatch);
    const apply = (slug: string, token: string, monitors: unknown[], rev: number) =>
      applyAt(mock!.url, slug, token, monitors, rev);
    const open = async () => {
      await start();
      const { body } = await signup("203.0.113.1");
      return { slug: body.team.slug as string, token: body.token as string };
    };

    it("takes 3 monitors without channels, refuses a 4th, and lists alerts", async () => {
      const { slug, token } = await open();
      const three = [monitor("A"), monitor("B"), monitor("C")];
      assert.equal((await apply(slug, token, three, 0)).status, 200);
      const fourth = await apply(slug, token, [...three, monitor("D")], 1);
      assert.equal(fourth.status, 403);
      assert.equal(fourth.body.error.code, "quota_exceeded");
      await mock!.stores.alerts.record(slug, {
        id: "1", monitor: "A", severity: "HIGH", at: new Date(clock).toISOString(),
        network: "ethereum_mainnet", tx_hash: "0x1", summary: "alert 1",
      });
      const alerts = await call("GET", `/v1/teams/${slug}/alerts`, token);
      assert.equal(alerts.status, 200);
      assert.deepEqual(alerts.body.alerts.map((a: { id: string }) => a.id), ["1"]);
    });

    it("refuses function monitors at plan and apply, takes an events-only list, and takes functions once claimed", async () => {
      const { slug, token } = await open();
      const events = monitor("E");
      const fn = {
        name: "F",
        network: "ethereum_mainnet",
        address: "0x0000000000000000000000000000000000000001",
        functions: ["function sweep(address token, address to)"],
        expression: null,
        severity: "HIGH",
        channels: [],
        enabled: true,
      };
      const list = [events, fn];
      const refused = [{ monitor: "F", field: "functions", message: UNCLAIMED_NO_FUNCTIONS }];
      const planned = await planAt(mock!.url, slug, token, list, 0);
      assert.equal(planned.status, 422);
      assert.equal(planned.body.error.code, "validation_failed");
      assert.deepEqual(planned.body.error.details.errors, refused);
      // A plan issued for exactly this list, as if before the rule: the apply refuses it the same way.
      const planId = randomBytes(16).toString("hex");
      await mock!.stores.plans.put({
        id: planId,
        caller: tokenPrincipal(parseToken(token)!.id),
        team: slug,
        baseRevision: 0,
        listKey: createHash("sha256").update(listKey(list), "utf8").digest("hex"),
        expiresAt: clock + 60_000,
      });
      const applied = await putAt(mock!.url, slug, token, planId, list, 0);
      assert.equal(applied.status, 422);
      assert.deepEqual(applied.body.error.details.errors, refused);
      assert.equal(mock!.team(slug).revision, 0);

      assert.equal((await apply(slug, token, [events], 0)).status, 200);
      const claimed = await fetch(`${mock!.url}/v1/teams/${slug}/claim`, {
        method: "POST",
        headers: { authorization: `Bearer ${USERS.solo.token}`, "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      assert.equal(claimed.status, 200);
      assert.equal((await apply(slug, USERS.solo.token, list, 1)).status, 200);
    });

    it("adds Discord and Slack channels only, and a webhook channel once claimed", async () => {
      const { slug, token } = await open();
      const add = (name: string, type: string, secret: string, bearer = token) =>
        call("POST", `/v1/teams/${slug}/channels`, bearer, { name, type, secret });
      const hook = await add("hook", "webhook", "https://hooks.example/t");
      assert.equal(hook.status, 422);
      assertMatchesContract("POST", "/v1/teams/{team}/channels", 422, hook.body);
      assert.equal(hook.body.error.code, "validation_failed");
      assert.equal(hook.body.error.message, UNCLAIMED_CHANNEL_TYPES);
      assert.match(hook.body.error.message, /dalmatian claim/);
      assert.deepEqual(mock!.team(slug).channels, []);
      assert.equal((await add("d", "discord", "https://discord.com/api/webhooks/1/abc")).status, 201);
      assert.equal((await add("s", "slack", "https://hooks.slack.com/services/T0/B0/abc")).status, 201);
      const claimed = await fetch(`${mock!.url}/v1/teams/${slug}/claim`, {
        method: "POST",
        headers: { authorization: `Bearer ${USERS.solo.token}`, "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      assert.equal(claimed.status, 200);
      assert.equal((await add("hook", "webhook", "https://hooks.example/t", USERS.solo.token)).status, 201);
    });

    it("cannot start an upgrade before claiming", async () => {
      const { slug, token } = await open();
      const r = await call("POST", `/v1/teams/${slug}/upgrade`, token, { plan: "pro" });
      assert.equal(r.status, 422);
      assert.equal(r.body.error.code, "validation_failed");
      assert.match(r.body.error.message, /dalmatian claim/);
    });

    it("stores feedback and gaps but never sends them", async () => {
      const { slug, token } = await open();
      for (const type of ["bug", "gap"]) {
        const r = await call("POST", `/v1/teams/${slug}/feedback`, token, { type, message: `an unclaimed ${type}` });
        assert.equal(r.status, 201, type);
      }
      assert.equal(mock!.feedback!.sent.length, 0);
      assert.ok(mock!.infos.some((i) => /unclaimed/.test(i.msg)));
    });

    it("bounds its gaps with its feedback, 20 a UTC day, refused as feedback is; a personal team's gaps are not", async () => {
      const { slug, token } = await open();
      const send = (type: string, t = token, team = slug) =>
        call("POST", `/v1/teams/${team}/feedback`, t, { type, message: `an unclaimed ${type}` });
      for (let i = 0; i < 10; i++) assert.equal((await send("bug")).status, 201);
      for (let i = 0; i < 10; i++) assert.equal((await send("gap")).status, 201);
      const over = await send("gap");
      assert.equal(over.status, 403);
      assert.equal(over.body.error.code, "quota_exceeded");
      assert.deepEqual(over.body, (await send("feedback")).body, "the error ordinary feedback gives");
      const personal = personalSlug(USERS.solo.id);
      for (let i = 0; i < 25; i++) assert.equal((await send("gap", USERS.solo.token, personal)).status, 201);
    });

    it("shows a monitor the compiler stopped as not_running with the claim reason", async () => {
      const { slug, token } = await open();
      await apply(slug, token, [monitor("m")], 0);
      await mock!.stores.compileStatus.replace(
        "ethereum_mainnet",
        new Map([[slug, { version: "v2", revision: mock!.team(slug).revision, errors: [{ monitor: null, reason: UNCLAIMED_STOPPED }] }]]),
      );
      const { body } = await call("GET", `/v1/teams/${slug}/status`, token);
      assert.deepEqual(
        body.monitors.map((m: any) => [m.name, m.state, m.reason]),
        [["m", "not_running", UNCLAIMED_STOPPED]],
      );
    });

    it("stops answering at delete_at, on team routes and in /v1/me", async () => {
      const { slug, token } = await open();
      clock = T0 + DELETE_MS - 1;
      assert.equal((await call("GET", `/v1/teams/${slug}/monitors`, token)).status, 200);
      clock = T0 + DELETE_MS;
      assert.equal((await call("GET", `/v1/teams/${slug}/monitors`, token)).status, 404);
      const me = await call("GET", "/v1/me", token);
      assert.deepEqual(me.body.teams, []);
    });
  });
});
