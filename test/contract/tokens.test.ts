// Team tokens: issue, list, use and revoke, against the production app over the
// in-memory store.
import assert from "node:assert/strict";
import { assertMatchesContract } from "../../src/contract/openapi.js";
import { hashSecret, MAX_LIVE_TOKENS_PER_TEAM, parseToken, tokenPrincipal } from "../../src/domain/tokens.js";
import { startTestServer, type TestServer } from "../support/server.js";

const TOKENS = "/v1/teams/{team}/tokens";
const TOKEN = "/v1/teams/{team}/tokens/{id}";
const DAY = 24 * 3600_000;

describe("team tokens", () => {
  let clock = Date.parse("2026-12-02T12:00:00Z");
  let mock: TestServer;
  beforeEach(async () => {
    clock = Date.parse("2026-12-02T12:00:00Z");
    mock = await startTestServer({ now: () => clock });
  });
  afterEach(async () => {
    await mock.close();
  });

  async function call(method: string, path: string, template: string, o: { token?: string | null; body?: unknown } = {}) {
    const token = o.token === undefined ? "test-token" : o.token;
    const res = await fetch(mock.url + path, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    });
    const text = await res.text();
    const body = text ? JSON.parse(text) : undefined;
    assertMatchesContract(method, template, res.status, body);
    return { status: res.status, body };
  }
  const issue = (body: unknown = { name: "ci" }, token?: string | null) =>
    call("POST", "/v1/teams/acme/tokens", TOKENS, { body, token });

  it("issues a token once, records its creator and expiry, and never lists the secret", async () => {
    const r = await issue({ name: "github-actions", expires_in_days: 30 });
    assert.equal(r.status, 201);
    assert.equal(r.body.name, "github-actions");
    assert.equal(r.body.created_by, "user_1");
    assert.equal(r.body.created_at, "2026-12-02T12:00:00.000Z");
    assert.equal(r.body.expires_at, new Date(clock + 30 * DAY).toISOString());
    const parsed = parseToken(r.body.token);
    assert.ok(parsed, "lkt_<id>_<secret>");
    assert.equal(parsed.id, r.body.id);

    // Only the hash is stored.
    const stored = mock.stores.tokens.tokens.get(r.body.id)!;
    assert.equal(stored.secretHash, hashSecret(parsed.secret));
    assert.ok(!JSON.stringify(stored).includes(parsed.secret));

    const list = await call("GET", "/v1/teams/acme/tokens", TOKENS);
    assert.deepEqual(list.body, {
      tokens: [
        {
          id: r.body.id,
          name: "github-actions",
          created_by: "user_1",
          created_at: r.body.created_at,
          expires_at: r.body.expires_at,
        },
      ],
    });
    assert.ok(!JSON.stringify(list.body).includes(parsed.secret));
  });

  it("defaults to 90 days", async () => {
    const r = await issue();
    assert.equal(r.body.expires_at, new Date(clock + 90 * DAY).toISOString());
  });

  it("a token acts for its team only: it reads acme, and globex is not found", async () => {
    await mock.stores.teams.addMember("globex", "user:user_1");
    const { body } = await issue();
    const me = await call("GET", "/v1/me", "/v1/me", { token: body.token });
    assert.equal(me.status, 200);
    assert.deepEqual(me.body.user, { id: tokenPrincipal(body.id), email: "" });
    assert.deepEqual(
      me.body.teams.map((t: any) => t.slug),
      ["acme"],
    );
    assert.equal((await call("GET", "/v1/teams/acme/monitors", "/v1/teams/{team}/monitors", { token: body.token })).status, 200);
    assert.equal((await call("GET", "/v1/teams/globex/monitors", "/v1/teams/{team}/monitors", { token: body.token })).status, 404);
  });

  it("revocation takes effect on the next request", async () => {
    const { body } = await issue();
    assert.equal((await call("GET", "/v1/me", "/v1/me", { token: body.token })).status, 200);
    const del = await call("DELETE", `/v1/teams/acme/tokens/${body.id}`, TOKEN);
    assert.equal(del.status, 204);
    assert.equal((await call("GET", "/v1/me", "/v1/me", { token: body.token })).status, 401);
    assert.deepEqual((await call("GET", "/v1/teams/acme/tokens", TOKENS)).body, { tokens: [] });
    assert.ok(!mock.team("acme").members.includes(tokenPrincipal(body.id)));
    // Revoking again, or an unknown id, is not found.
    assert.equal((await call("DELETE", `/v1/teams/acme/tokens/${body.id}`, TOKEN)).status, 404);
    assert.equal((await call("DELETE", "/v1/teams/acme/tokens/nope", TOKEN)).status, 404);
    // An overlong id is not found too, not a storage error.
    assert.equal((await call("DELETE", `/v1/teams/acme/tokens/${"a".repeat(2000)}`, TOKEN)).status, 404);
  });

  it("another team's token cannot be revoked through this team", async () => {
    await mock.stores.teams.addMember("globex", "user:user_1");
    const g = await call("POST", "/v1/teams/globex/tokens", TOKENS, { body: { name: "g" } });
    assert.equal((await call("DELETE", `/v1/teams/acme/tokens/${g.body.id}`, TOKEN)).status, 404);
    assert.equal((await call("GET", "/v1/me", "/v1/me", { token: g.body.token })).status, 200);
  });

  it("an expired token is refused, and still listed until revoked", async () => {
    const { body } = await issue({ name: "short", expires_in_days: 1 });
    clock += DAY - 1;
    assert.equal((await call("GET", "/v1/me", "/v1/me", { token: body.token })).status, 200);
    clock += 1;
    assert.equal((await call("GET", "/v1/me", "/v1/me", { token: body.token })).status, 401);
    assert.equal((await call("GET", "/v1/teams/acme/tokens", TOKENS)).body.tokens.length, 1);
  });

  it("a wrong secret, a malformed token and a forged id are refused", async () => {
    const { body } = await issue();
    const p = parseToken(body.token)!;
    const flipped = p.secret[0] === "A" ? "B" + p.secret.slice(1) : "A" + p.secret.slice(1);
    for (const bad of [`lkt_${p.id}_${flipped}`, `lkt_${p.id}`, `lkt_${"0".repeat(32)}_${p.secret}`, body.token + "x"]) {
      assert.equal((await call("GET", "/v1/me", "/v1/me", { token: bad })).status, 401, bad);
    }
  });

  it("a team token cannot issue, list or revoke tokens", async () => {
    const { body } = await issue();
    const asToken = { token: body.token };
    for (const r of [
      await issue({ name: "x" }, body.token),
      await call("GET", "/v1/teams/acme/tokens", TOKENS, asToken),
      await call("DELETE", `/v1/teams/acme/tokens/${body.id}`, TOKEN, asToken),
    ]) {
      assert.equal(r.status, 422);
      assert.match(r.body.error.message, /team tokens cannot/);
    }
    assert.equal((await call("GET", "/v1/me", "/v1/me", asToken)).status, 200);
  });

  it("a non-member gets not found, and no bearer is unauthorized", async () => {
    assert.equal((await call("POST", "/v1/teams/globex/tokens", TOKENS, { body: { name: "x" } })).status, 404);
    assert.equal((await call("GET", "/v1/teams/globex/tokens", TOKENS)).status, 404);
    assert.equal((await issue({ name: "x" }, null)).status, 401);
  });

  it("refuses a malformed body", async () => {
    for (const body of [
      {},
      { name: "" },
      { name: " padded" },
      { name: "x".repeat(65) },
      { name: "tab\there" },
      { name: "x", expires_in_days: 0 },
      { name: "x", expires_in_days: 366 },
      { name: "x", expires_in_days: 1.5 },
      { name: "x", extra: true },
    ]) {
      assert.equal((await issue(body)).status, 422, JSON.stringify(body));
    }
  });

  it(`holds at most ${MAX_LIVE_TOKENS_PER_TEAM} unrevoked tokens; revoking one frees a slot`, async () => {
    let first = "";
    for (let i = 0; i < MAX_LIVE_TOKENS_PER_TEAM; i++) {
      const r = await issue({ name: `t${i}` });
      assert.equal(r.status, 201);
      first ||= r.body.id;
    }
    const over = await issue({ name: "over" });
    assert.equal(over.status, 403);
    assert.equal(over.body.error.code, "quota_exceeded");
    assert.equal((await call("DELETE", `/v1/teams/acme/tokens/${first}`, TOKEN)).status, 204);
    assert.equal((await issue({ name: "again" })).status, 201);
  });
});
