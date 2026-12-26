// POST /v1/teams/{team}/claim: a person takes an unclaimed team with its sign-up token. Every refusal must be the same
// 404, so a caller learns nothing about which part of the slug and token pair was wrong.
import assert from "node:assert/strict";
import { parseToken } from "../../src/domain/tokens.js";
import { MAX_CREATED_TEAMS } from "../../src/domain/teams.js";
import { CLAIM_MS, DELETE_MS } from "../../src/domain/unclaimed.js";
import { startTestServer, USERS, type TestServer } from "../support/server.js";
import { apply, call, monitor, plan, put } from "../support/unclaimed-api.js";

const T0 = Date.UTC(2026, 11, 11, 10, 0, 0);

describe("POST /v1/teams/{team}/claim", () => {
  let clock = T0;
  let mock: TestServer;
  beforeEach(async () => {
    clock = T0;
    // Every sign-up here comes from 127.0.0.1; some tests open more teams than one address may in a day.
    mock = await startTestServer({ now: () => clock, signupsPerAddress: 10 });
  });
  afterEach(async () => {
    await mock.close();
  });

  const signup = async () => {
    const res = await fetch(mock.url + "/v1/signup", { method: "POST" });
    const body = (await res.json()) as { team: { slug: string }; token: string };
    return { slug: body.team.slug, token: body.token };
  };
  const claim = async (slug: string, bearer: string | null, token: unknown) => {
    const res = await fetch(`${mock.url}/v1/teams/${slug}/claim`, {
      method: "POST",
      headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    return { status: res.status, text: await res.text() };
  };
  const json = (r: { text: string }) => JSON.parse(r.text);
  const get = (path: string, token: string) => call(mock.url, "GET", path, token);

  it("makes the person the owner on the personal plan and leaves everything else as it was", async () => {
    const { slug, token } = await signup();
    await mock.stores.teams.addChannel(slug, { name: "ops", type: "discord" }, "ciphertext");
    assert.equal((await apply(mock.url, slug, token, [monitor("A"), monitor("B")], 0)).status, 200);
    await mock.stores.alerts.record(slug, {
      id: "1", monitor: "A", severity: "HIGH", at: new Date(clock).toISOString(),
      network: "ethereum_mainnet", tx_hash: "0x1", summary: "alert 1",
    });
    const before = mock.team(slug);
    const kept = JSON.stringify({ m: before.monitors, c: before.channels, r: before.revision });

    const r = await claim(slug, USERS.solo.token, token);
    assert.equal(r.status, 200);
    const team = json(r);
    assert.equal(team.role, "owner");
    assert.equal(team.plan, "personal");
    assert.equal(team.monitors.limit, 10);
    assert.equal(team.monitors.current, 2);
    assert.equal(team.claim_by, undefined);
    assert.equal(team.delete_at, undefined);
    const after = mock.team(slug);
    assert.equal(JSON.stringify({ m: after.monitors, c: after.channels, r: after.revision }), kept);
    assert.equal((await get(`/v1/teams/${slug}/alerts`, USERS.solo.token)).body.alerts.length, 1);
    const me = await get("/v1/me", USERS.solo.token);
    assert.ok(me.body.teams.some((t: { slug: string; role: string }) => t.slug === slug && t.role === "owner"));
    const up = await call(mock.url, "POST", `/v1/teams/${slug}/upgrade`, USERS.solo.token, { plan: "pro" });
    assert.doesNotMatch(JSON.stringify(up.body), /dalmatian claim/);
  });

  it("cancels the sign-up token, says so in the answer, and leaves the owner to issue a new one", async () => {
    const { slug, token } = await signup();
    assert.equal((await get(`/v1/teams/${slug}/monitors`, token)).status, 200);
    const { signup_token } = json(await claim(slug, USERS.solo.token, token));
    assert.equal(signup_token.revoked, true);
    assert.match(signup_token.next, /is cancelled: a request with it now answers 401/);
    assert.ok(signup_token.next.includes(`POST /v1/teams/${slug}/tokens`));

    // The normal 401, the same as for a token that never existed.
    const old = [
      await get(`/v1/teams/${slug}/monitors`, token),
      await get("/v1/me", token),
      await plan(mock.url, slug, token, [monitor("A")], 0),
    ];
    const unknown = await get("/v1/me", `lkt_${"0".repeat(32)}_${"a".repeat(43)}`);
    assert.equal(unknown.status, 401);
    for (const r of old) assert.deepEqual(r, unknown);
    // Only a claim's answer carries the field.
    const me = await get("/v1/me", USERS.solo.token);
    assert.ok(!JSON.stringify(me.body).includes("signup_token"));

    assert.deepEqual((await get(`/v1/teams/${slug}/tokens`, USERS.solo.token)).body.tokens, []);
    const issued = await call(mock.url, "POST", `/v1/teams/${slug}/tokens`, USERS.solo.token, { name: "agent" });
    assert.equal(issued.status, 201);
    assert.equal((await get(`/v1/teams/${slug}/monitors`, issued.body.token)).status, 200);
  });

  it("changes nothing when a claim is repeated, and never touches a token issued after it", async () => {
    const { slug, token } = await signup();
    assert.equal((await claim(slug, USERS.solo.token, token)).status, 200);
    const issued = await call(mock.url, "POST", `/v1/teams/${slug}/tokens`, USERS.solo.token, { name: "agent" });
    for (const again of [USERS.solo.token, USERS.solo2.token]) {
      assert.equal((await claim(slug, again, token)).status, 404);
      assert.equal((await claim(slug, again, issued.body.token)).status, 404);
    }
    assert.equal((await get(`/v1/teams/${slug}/monitors`, issued.body.token)).status, 200);
    // How the person finds the account when the first answer was lost.
    const me = await get("/v1/me", USERS.solo.token);
    assert.ok(me.body.teams.some((t: { slug: string; role: string }) => t.slug === slug && t.role === "owner"));
  });

  it("applies after the claim a 4-monitor list it refused before", async () => {
    const { slug, token } = await signup();
    const four = [monitor("A"), monitor("B"), monitor("C"), monitor("D")];
    // The API issues a plan over the limit; only the apply is refused.
    const issued = await plan(mock.url, slug, token, four, 0);
    assert.equal(issued.status, 200);
    assert.equal((await put(mock.url, slug, token, issued.body.plan_id, four, 0)).status, 403);
    assert.equal((await claim(slug, USERS.solo.token, token)).status, 200);
    // A plan belongs to the caller that asked for it, so the person plans again.
    assert.equal((await put(mock.url, slug, USERS.solo.token, issued.body.plan_id, four, 0)).status, 409);
    assert.equal((await apply(mock.url, slug, USERS.solo.token, four, 0)).status, 200);
    assert.equal((await apply(mock.url, slug, USERS.solo.token, [...four, monitor("E")], 1)).status, 200);
  });

  it("claims after claim_by and before delete_at", async () => {
    const { slug, token } = await signup();
    clock = T0 + CLAIM_MS + 1;
    assert.equal((await claim(slug, USERS.solo.token, token)).status, 200);
  });

  it("answers the same 404 for every refusal", async () => {
    const a = await signup();
    const b = await signup();
    const c = await signup();
    const d = await signup();
    const e = await signup();
    const wrongSecret = `${a.token.slice(0, -4)}${a.token.endsWith("aaaa") ? "bbbb" : "aaaa"}`;
    const idOf = (t: string) => parseToken(t)!.id;
    await mock.stores.tokens.revokeToken(c.slug, idOf(c.token), clock);
    assert.equal((await claim(d.slug, USERS.solo.token, d.token)).status, 200);

    const refusals = {
      wrongSecret: await claim(a.slug, USERS.solo.token, wrongSecret),
      otherTeamsToken: await claim(a.slug, USERS.solo.token, b.token),
      revoked: await claim(c.slug, USERS.solo.token, c.token),
      alreadyClaimed: await claim(d.slug, USERS.solo2.token, d.token),
      unknownSlug: await claim(`a-${"0".repeat(32)}`, USERS.solo.token, a.token),
      malformed: await claim(a.slug, USERS.solo.token, "not a token"),
      empty: await claim(a.slug, USERS.solo.token, ""),
    };
    clock = T0 + DELETE_MS;
    const expired = { expired: await claim(e.slug, USERS.solo.token, e.token) };
    const all = { ...refusals, ...expired };
    for (const [why, r] of Object.entries(all)) {
      assert.equal(r.status, 404, why);
      assert.equal(r.text, refusals.wrongSecret.text, why);
    }
    assert.equal(json(refusals.wrongSecret).error.code, "not_found");
    // Nothing was claimed by a refused request, and no token was cancelled.
    for (const kept of [a, b, e]) {
      assert.equal(mock.team(kept.slug).plan, "unclaimed");
      assert.equal((await mock.stores.tokens.getToken(idOf(kept.token)))?.revokedAt, null);
    }
  });

  it("lets only one of two simultaneous claims win", async () => {
    const { slug, token } = await signup();
    const rs = await Promise.all([claim(slug, USERS.solo.token, token), claim(slug, USERS.solo2.token, token)]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 404]);
  });

  it("refuses the team token as the caller (422) and a missing bearer (401)", async () => {
    const { slug, token } = await signup();
    const asToken = await claim(slug, token, token);
    assert.equal(asToken.status, 422);
    assert.ok(!asToken.text.includes(token));
    assert.equal((await claim(slug, null, token)).status, 401);
    assert.equal(mock.team(slug).plan, "unclaimed");
  });

  it("refuses a body without a string token (422) before looking anything up", async () => {
    const { slug } = await signup();
    for (const token of [undefined, 5, null, { a: 1 }]) {
      assert.equal((await claim(slug, USERS.solo.token, token)).status, 422, JSON.stringify(token));
    }
  });

  it("refuses a person at the created-teams limit and leaves the team claimable", async () => {
    const { slug, token } = await signup();
    for (let i = 0; i < MAX_CREATED_TEAMS; i++) {
      const r = await call(mock.url, "POST", "/v1/teams", USERS.solo.token, { name: `Team ${i}`, slug: `team-${i}` });
      assert.equal(r.status, 201);
    }
    const r = await claim(slug, USERS.solo.token, token);
    assert.equal(r.status, 403);
    assert.equal(json(r).error.code, "quota_exceeded");
    assert.equal(mock.team(slug).plan, "unclaimed");
    assert.equal((await get(`/v1/teams/${slug}/monitors`, token)).status, 200, "the token still works");
    assert.equal((await claim(slug, USERS.solo2.token, token)).status, 200);
  });

  it("keeps the token out of every log line, including a failing handler", async () => {
    const { slug, token } = await signup();
    await claim(slug, USERS.solo.token, token);
    await claim(slug, USERS.solo2.token, token);
    const second = await signup();
    mock.stores.teams.claimTeam = async () => {
      throw new Error("boom");
    };
    assert.equal((await claim(second.slug, USERS.solo.token, second.token)).status, 500);
    assert.equal((await get(`/v1/teams/${second.slug}/monitors`, second.token)).status, 200, "not cancelled");
    assert.ok(mock.errors.length > 0);
    const logged = JSON.stringify([mock.requests, mock.infos, mock.errors]);
    for (const t of [token, second.token]) {
      assert.ok(!logged.includes(t));
      assert.ok(!logged.includes(parseToken(t)!.secret));
    }
  });
});
