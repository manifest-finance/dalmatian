// Ported from lookout-skills mock/auth.test.ts. Changes: mocha's `it`; state
// through the test server's seams. Not ported, because the device flow lives at
// the identity provider and is outside this service per the contract: the
// device-flow, refresh, revocation and autoApprove tests. The well-known test
// checks the configured metadata instead of the mock's own /oauth endpoints.
// The duplicate-name channel case uses an https secret, since secrets must now be
// https URLs, so it still tests the duplicate rather than the secret.
import { unpackWebhookSecret } from "../../src/secrets/webhook-secret.js";
import assert from "node:assert/strict";
import { assertMatchesContract, documentedOperations } from "../../src/contract/openapi.js";
import { startTestServer, type TestServer } from "../support/server.js";

describe("auth and channels contract (ported from mock/auth.test.ts)", () => {
const test = it;
// One server per test keeps each test independent of the others.
let mock: TestServer;
beforeEach(async () => { mock = await startTestServer(); });
afterEach(async () => { await mock.close(); });

async function raw(method: string, path: string, o: { token?: string | null; body?: unknown } = {}) {
  const token = o.token === undefined ? "test-token" : o.token;
  const res = await fetch(mock.url + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(o.body ? { "content-type": "application/json" } : {}) },
    body: o.body ? JSON.stringify(o.body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}
function check(method: string, template: string, r: { status: number; body: unknown }) {
  assertMatchesContract(method, template, r.status, r.body);
  return r.body as any;
}
const get = async (path: string, template = path) => check("GET", template, await raw("GET", path));
const post = async (path: string, body: unknown, template = path) => check("POST", template, await raw("POST", path, { body }));
const CH = "/v1/teams/{team}/channels";

test("me returns the user and the team's usage against its limit", async () => {
  const me = await get("/v1/me");
  assert.deepEqual(me.teams, [{ slug: "acme", name: "Acme Corp", plan: "starter", monitors: { current: 0, limit: 10 }, role: "owner" }]);
  assert.deepEqual(me.user, { id: "user_1", email: "dev@example.com" });
});

test("no bearer is unauthorized", async () => {
  const r = await raw("GET", "/v1/me", { token: null });
  assert.equal(r.status, 401);
  assertMatchesContract("GET", "/v1/me", 401, r.body);
  assert.equal(r.body.error.code, "unauthorized");
  assert.equal((await raw("GET", "/v1/me", { token: "nope" })).status, 401);
});

test("the second seeded bearer is ops@example.com in acme", async () => {
  const r = await raw("GET", "/v1/me", { token: "other-token" });
  assert.equal(r.body.user.email, "ops@example.com");
  assert.equal(r.body.teams[0].slug, "acme");
});

test("a team the caller is not in is indistinguishable from a missing team", async () => {
  const a = await raw("GET", "/v1/teams/globex/channels"), b = await raw("GET", "/v1/teams/nope/channels");
  assert.equal(a.status, 404); assert.deepEqual(a.body, b.body);
  assertMatchesContract("GET", CH, 404, a.body);
  assert.equal(mock.team("globex").limit, null);
  assert.equal((await raw("GET", "/v1/teams/constructor/channels")).status, 404);
  assert.equal((await raw("GET", "/v1/teams/ac%6De/channels")).status, 200);
});

test("well-known metadata points at the device and token endpoints", async () => {
  const m = await get("/.well-known/oauth-authorization-server");
  assert.deepEqual(m, {
    ...mock.oauth,
    response_types_supported: [],
    grant_types_supported: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
  });
  assert.equal(m.client_id, "dalmatian-cli", "the document names the client id a public client sends");
  assertMatchesContract("GET", "/.well-known/oauth-authorization-server", 200, m);
  const anon = await raw("GET", "/.well-known/oauth-authorization-server", { token: null });
  assert.equal(anon.status, 200);
});

test("channel secret is accepted and never returned", async () => {
  const created = await post("/v1/teams/acme/channels", { name: "ops", type: "slack", secret: "https://hooks.slack.com/services/T0/B0/abc" }, CH);
  assert.deepEqual(created, { name: "ops", type: "slack" });
  const list = await get("/v1/teams/acme/channels", CH);
  assert.ok(!JSON.stringify(list).includes("hooks.slack.com"));
  assert.deepEqual(list.channels.map((c: any) => c.name).sort(), ["ops", "security"]);
  const stored = mock.team("acme").channels.find((c) => c.name === "ops")!.secret;
  assert.ok(!stored.includes("hooks.slack.com"), "the stored secret is encrypted");
  assert.equal(await mock.cipher.decrypt(stored, { team: "acme", channel: "ops" }), "https://hooks.slack.com/services/T0/B0/abc");
});

test("a webhook channel's signing key is shown once, at creation, and stored encrypted with its URL", async () => {
  const url = "https://hooks.example/signed";
  const made = await post("/v1/teams/acme/channels", { name: "signed", type: "webhook", secret: url }, CH);
  assert.match(made.signing_key, /^dwk_[\w-]{43}$/);
  const listed = await raw("GET", "/v1/teams/acme/channels");
  assert.ok(!JSON.stringify(listed.body).includes("dwk_"));
  const stored = mock.team("acme").channels.find((c) => c.name === "signed")!.secret;
  assert.deepEqual(unpackWebhookSecret(await mock.cipher.decrypt(stored, { team: "acme", channel: "signed" })), {
    url,
    signingKey: made.signing_key,
  });
  const chat = await post("/v1/teams/acme/channels", { name: "chat", type: "slack", secret: "https://hooks.slack.com/services/T0/B0/x" }, CH);
  assert.deepEqual(chat, { name: "chat", type: "slack" });
  for (const name of ["signed", "chat"]) assert.equal((await raw("DELETE", `/v1/teams/acme/channels/${name}`)).status, 204);
});

test("duplicate channel name and unknown type are validation_failed", async () => {
  for (const body of [{ name: "security", type: "slack", secret: "https://x.example" }, { name: "new", type: "sms", secret: "https://x.example" }]) {
    const r = await raw("POST", "/v1/teams/acme/channels", { body });
    assert.equal(r.status, 422);
    assertMatchesContract("POST", CH, 422, r.body);
    assert.equal(r.body.error.code, "validation_failed");
  }
});

test("deleting a channel removes it; one a monitor references is validation_failed", async () => {
  await post("/v1/teams/acme/channels", { name: "temp", type: "webhook", secret: "https://hooks.example/t" }, CH);
  const del = await raw("DELETE", "/v1/teams/acme/channels/temp");
  assert.equal(del.status, 204);
  assertMatchesContract("DELETE", `${CH}/{name}`, 204, del.body);
  assert.ok(!(await get("/v1/teams/acme/channels", CH)).channels.some((c: any) => c.name === "temp"));

  mock.team("acme").monitors.push({
    name: "m", network: "ethereum_mainnet", address: "0x0", events: [], expression: null,
    severity: "INFO", channels: ["security"], enabled: true,
  });
  const r = await raw("DELETE", "/v1/teams/acme/channels/security");
  assert.equal(r.status, 422);
  assertMatchesContract("DELETE", `${CH}/{name}`, 422, r.body);
  mock.team("acme").monitors.length = 0;
  assert.equal((await raw("DELETE", "/v1/teams/acme/channels/missing")).status, 404);
});

test("schema lists the eight checks with their parameters", async () => {
  const s = await get("/v1/schema");
  assert.deepEqual(Object.keys(s.checks).sort(), ["balance_below", "depeg", "eoa_approval", "frequency", "oracle_change", "rate_limit", "reserve_below", "supply_change"]);
  assert.deepEqual(Object.keys(s.checks.depeg).sort(),
    ["critical_band", "feeds", "pool", "token0_decimals", "token1_decimals", "warn_band"]);
});

test("the contract rejects undocumented shapes, statuses and routes", () => {
  assert.throws(() => assertMatchesContract("GET", "/v1/me", 200, { user: { id: "1", email: "a" }, teams: [], extra: 1 }));
  assert.throws(() => assertMatchesContract("GET", "/v1/me", 418, {}));
  assert.throws(() => assertMatchesContract("GET", "/v1/nope", 200, {}));
  assert.throws(() => assertMatchesContract("POST", CH, 201, { name: "a", type: "slack", secret: "s" }));
  assert.ok(documentedOperations().some((o) => o.method === "DELETE" && o.statuses.includes(204)));
});

test("seen records each response by method, template and status", async () => {
  await raw("GET", "/v1/teams/acme/channels"); await raw("GET", "/v1/me", { token: null });
  assert.ok(mock.seen.has("GET /v1/teams/{team}/channels 200"));
  assert.ok(mock.seen.has("GET /v1/me 401"));
});

test("a response that drifts from the contract is answered 500 internal", async () => {
  mock.team("acme").name = 42 as any;
  const res = await fetch(mock.url + "/v1/me", { headers: { authorization: "Bearer test-token" } });
  assert.equal(res.status, 500);
  assert.equal(((await res.json()) as any).error.code, "internal");
});
});
