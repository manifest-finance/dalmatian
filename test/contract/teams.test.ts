// Ported from lookout-skills mock/teams.test.ts: create, rename and delete teams; owner and member roles;
// one-time invite codes. Changes: mocha's `it`; state through the test server's seams; the invitee is the seeded
// solo person (user_3), who has a personal team, so "in no team" reads as "not in that team". Not ported: the
// mock's refusal of the slug "constructor", which guards the mock's object-keyed state and is no API rule.
import assert from "node:assert/strict";
import { assertMatchesContract } from "../../src/contract/openapi.js";
import { emptyBilling } from "../../src/domain/billing.js";
import { personalSlug } from "../../src/domain/personal.js";
import { startTestServer, USERS, type TestServer } from "../support/server.js";

describe("team management contract (ported from mock/teams.test.ts)", () => {
const test = it;
let mock: TestServer;
beforeEach(async () => { mock = await startTestServer(); });
afterEach(async () => { await mock.close(); });

const TEAMS = "/v1/teams", TEAM = "/v1/teams/{team}", MEMBERS = "/v1/teams/{team}/members",
  MEMBER = "/v1/teams/{team}/members/{principal}", INVITES = "/v1/teams/{team}/invites",
  INVITE = "/v1/teams/{team}/invites/{id}", ACCEPT = "/v1/invites/accept";
async function call(method: string, path: string, template: string, o: { token?: string; body?: unknown } = {}) {
  const res = await fetch(mock.url + path, {
    method,
    headers: { authorization: `Bearer ${o.token ?? "test-token"}`, ...(o.body !== undefined ? { "content-type": "application/json" } : {}) },
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  const text = await res.text();
  const body = text ? JSON.parse(text) : undefined;
  assertMatchesContract(method, template, res.status, body);
  return { status: res.status, body };
}
const create = (body: unknown, token?: string) => call("POST", TEAMS, TEAMS, { body, token });
const invite = (team: string, body: unknown = {}, token?: string) => call("POST", `/v1/teams/${team}/invites`, INVITES, { body, token });
const accept = (code: string, token = USERS.solo.token) => call("POST", ACCEPT, ACCEPT, { body: { code }, token });
const member = (team: string, principal: string) => `/v1/teams/${team}/members/${encodeURIComponent(principal)}`;
const me = async (token = "test-token") => (await call("GET", "/v1/me", "/v1/me", { token })).body;
const tokenFor = async (team: string) => (await call("POST", `/v1/teams/${team}/tokens`, "/v1/teams/{team}/tokens", { body: { name: "ci" } })).body;

test("a person creates a team, owns it, and sees it with its role in /v1/me", async () => {
  const r = await create({ name: "Harbor Labs" });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body, { slug: "harbor-labs", name: "Harbor Labs", plan: "personal", monitors: { current: 0, limit: 10 }, role: "owner" });
  const teams = (await me()).teams;
  assert.deepEqual(teams.map((t: any) => [t.slug, t.role]), [["acme", "owner"], ["harbor-labs", "owner"]]);
  assert.equal((await create({ name: "Other", slug: "harbor-2" })).body.slug, "harbor-2");
});

test("create refuses a taken, reserved or malformed slug, a bad name, and a team token", async () => {
  for (const b of [{ name: "Acme", slug: "acme" }, { name: "x", slug: "u-me" }, { name: "x", slug: "Bad" }, { name: "x", slug: "-x" },
    { name: "x", slug: "x".repeat(65) }, { name: "!!!" }, {}, { name: "" }, { name: " x" }, { name: "x".repeat(65) },
    { name: "x", extra: 1 }]) {
    const r = await create(b);
    assert.equal(r.status, 422, JSON.stringify(b));
    assert.equal(r.body.error.code, "validation_failed");
  }
  const tok = await tokenFor("acme");
  assert.equal((await create({ name: "Bot team" }, tok.token)).status, 422);
});

test("a person may have created at most 10 teams that still exist", async () => {
  for (let i = 0; i < 10; i++) assert.equal((await create({ name: `t${i}` })).status, 201);
  const over = await create({ name: "t10" });
  assert.equal(over.status, 403);
  assert.equal(over.body.error.code, "quota_exceeded");
  assert.equal((await create({ name: "theirs" }, "other-token")).status, 201);
  assert.equal((await call("DELETE", "/v1/teams/t0", TEAM)).status, 204);
  assert.equal((await create({ name: "t10" })).status, 201);
});

test("an owner renames the team; the slug stays", async () => {
  const r = await call("PATCH", "/v1/teams/acme", TEAM, { body: { name: "Acme Inc" } });
  assert.equal(r.status, 200);
  assert.equal(r.body.slug, "acme");
  assert.equal(r.body.name, "Acme Inc");
  for (const b of [{}, { name: "" }, { name: "x", slug: "y" }, { name: "Renamed", extra: 1 }]) {
    assert.equal((await call("PATCH", "/v1/teams/acme", TEAM, { body: b })).status, 422, JSON.stringify(b));
  }
  // A refused rename changes nothing.
  assert.equal((await me()).teams.find((t: any) => t.slug === "acme").name, "Acme Inc");
  assert.equal((await call("PATCH", "/v1/teams/globex", TEAM, { body: { name: "x" } })).status, 404);
});

test("an invite code joins the invitee once with its role and label, and lists the member", async () => {
  const inv = await invite("acme", { label: "new@example.com" });
  assert.equal(inv.status, 201);
  assert.match(inv.body.code, /^lki_[0-9a-f]{32}_[A-Za-z0-9_-]{43}$/);
  assert.equal(inv.body.role, "member");
  assert.equal(inv.body.created_by, "user_1");
  const listed = await call("GET", "/v1/teams/acme/invites", INVITES);
  assert.deepEqual(listed.body.invites.map((i: any) => i.id), [inv.body.id]);
  assert.ok(!JSON.stringify(listed.body).includes(inv.body.code));

  // A caller who is already a member gets the team back and consumes nothing.
  const already = await accept(inv.body.code, "other-token");
  assert.deepEqual([already.status, already.body.slug, already.body.role], [200, "acme", "owner"]);
  assert.equal((await call("GET", "/v1/teams/acme/invites", INVITES)).body.invites.length, 1);

  const joined = await accept(inv.body.code);
  assert.equal(joined.status, 200);
  assert.deepEqual([joined.body.slug, joined.body.role], ["acme", "member"]);
  assert.deepEqual((await me(USERS.solo.token)).teams.map((t: any) => t.slug), ["acme"]);
  assert.deepEqual((await call("GET", "/v1/teams/acme/invites", INVITES)).body.invites, []);

  const members = (await call("GET", "/v1/teams/acme/members", MEMBERS)).body.members;
  assert.deepEqual(members.map((m: any) => [m.principal, m.kind, m.role, m.label]), [
    ["user:user_1", "user", "owner", null], ["user:user_2", "user", "owner", null], ["user:user_3", "user", "member", "new@example.com"],
  ]);
  assert.equal(members[0].added_at, null);
  assert.equal(typeof members[2].added_at, "string");

  // A team token cannot redeem a code, even an open one.
  const open = await invite("acme");
  const byToken = await call("POST", ACCEPT, ACCEPT, { body: { code: open.body.code }, token: (await tokenFor("acme")).token });
  assert.equal(byToken.status, 422);
});

test("a used, revoked or unknown code is a 404 with a fixed message while it would still be valid", async () => {
  await mock.close();
  let now = Date.parse("2026-12-08T00:00:00Z");
  mock = await startTestServer({ now: () => now });
  await create({ name: "Solo" });
  const notFound = async (code: string) => {
    const r = await accept(code, "other-token");
    assert.equal(r.status, 404, code);
    assert.deepEqual(r.body.error, { code: "not_found", message: "invite not found" });
  };
  // Used: redeemed once, then a replay by a different person is refused a minute later.
  const used = await invite("solo");
  assert.equal((await accept(used.body.code)).status, 200);
  now += 60_000;
  await notFound(used.body.code);
  assert.ok(!(await me("other-token")).teams.some((t: any) => t.slug === "solo"));
  // Revoked: refused at once, and revoking twice is a 404.
  const revoked = await invite("solo");
  assert.equal((await call("DELETE", `/v1/teams/solo/invites/${revoked.body.id}`, INVITE)).status, 204);
  assert.equal((await call("DELETE", `/v1/teams/solo/invites/${revoked.body.id}`, INVITE)).status, 404);
  await notFound(revoked.body.code);
  await notFound("lki_nope");
  assert.deepEqual((await call("GET", "/v1/teams/solo/invites", INVITES)).body.invites, []);
});

test("a code expires 7 days after it was created", async () => {
  await mock.close();
  let now = Date.parse("2026-12-08T00:00:00Z");
  mock = await startTestServer({ now: () => now });
  await create({ name: "Solo" });
  const a = await invite("solo"), b = await invite("solo");
  assert.equal(a.body.expires_at, "2026-12-15T00:00:00.000Z");
  now += 7 * 86_400_000 - 1;
  assert.equal((await accept(a.body.code)).status, 200);
  now += 1;   // expires_at itself is past
  const r = await accept(b.body.code, "other-token");
  assert.deepEqual([r.status, r.body.error.message], [404, "invite not found"]);
  assert.deepEqual((await call("GET", "/v1/teams/solo/invites", INVITES)).body.invites, []);
  assert.equal((await call("DELETE", `/v1/teams/solo/invites/${b.body.id}`, INVITE)).status, 404);
});

test("an owner invite makes an owner; invite bodies are checked", async () => {
  const inv = await invite("acme", { role: "owner" });
  assert.equal((await accept(inv.body.code)).body.role, "owner");
  for (const b of [{ role: "admin" }, { label: "" }, { label: "x".repeat(129) }, { extra: 1 }]) {
    assert.equal((await invite("acme", b)).status, 422, JSON.stringify(b));
  }
  assert.equal((await call("POST", ACCEPT, ACCEPT, { body: {}, token: USERS.solo.token })).status, 422);
});

test("a team holds at most 50 open invites", async () => {
  let first = "";
  for (let i = 0; i < 50; i++) {
    const r = await invite("acme");
    assert.equal(r.status, 201);
    first ||= r.body.id;
  }
  const over = await invite("acme");
  assert.equal(over.status, 403);
  assert.equal(over.body.error.code, "quota_exceeded");
  await call("DELETE", `/v1/teams/acme/invites/${first}`, INVITE);
  assert.equal((await invite("acme")).status, 201);
});

test("a member who is not an owner cannot manage the team, but can use it and leave it", async () => {
  await accept((await invite("acme")).body.code);
  const open = (await invite("acme")).body;
  const asMember = { token: USERS.solo.token };
  for (const r of [
    await call("PATCH", "/v1/teams/acme", TEAM, { ...asMember, body: { name: "x" } }),
    await call("DELETE", "/v1/teams/acme", TEAM, asMember),
    await invite("acme", {}, USERS.solo.token),
    await call("GET", "/v1/teams/acme/invites", INVITES, asMember),
    await call("DELETE", `/v1/teams/acme/invites/${open.id}`, INVITE, asMember),
    await call("PATCH", member("acme", "user:user_3"), MEMBER, { ...asMember, body: { role: "owner" } }),
    await call("DELETE", member("acme", "user:user_2"), MEMBER, asMember),
  ]) {
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, "forbidden");
  }
  assert.deepEqual((await call("GET", "/v1/teams/acme/invites", INVITES)).body.invites.map((i: any) => i.id), [open.id]);
  assert.equal((await call("GET", "/v1/teams/acme/members", MEMBERS, asMember)).status, 200);
  assert.equal((await call("GET", "/v1/teams/acme/channels", "/v1/teams/{team}/channels", asMember)).status, 200);
  assert.equal((await call("DELETE", member("acme", "user:user_3"), MEMBER, asMember)).status, 204);
  assert.ok(!(await me(USERS.solo.token)).teams.some((t: any) => t.slug === "acme"));
});

test("a team token may list members and nothing else in team management", async () => {
  const tok = (await tokenFor("acme")).token;
  const open = (await invite("acme")).body;
  assert.equal((await call("GET", "/v1/teams/acme/members", MEMBERS, { token: tok })).status, 200);
  assert.ok(!JSON.stringify((await call("GET", "/v1/teams/acme/members", MEMBERS)).body).includes("token:"));
  assert.equal((await me(tok)).teams[0].role, "member");
  for (const r of [
    await call("PATCH", "/v1/teams/acme", TEAM, { token: tok, body: { name: "x" } }),
    await call("DELETE", "/v1/teams/acme", TEAM, { token: tok }),
    await invite("acme", {}, tok),
    await call("GET", "/v1/teams/acme/invites", INVITES, { token: tok }),
    await call("DELETE", `/v1/teams/acme/invites/${open.id}`, INVITE, { token: tok }),
    await call("PATCH", member("acme", "user:user_2"), MEMBER, { token: tok, body: { role: "member" } }),
    await call("DELETE", member("acme", "user:user_2"), MEMBER, { token: tok }),
  ]) assert.equal(r.status, 422);
  assert.equal((await call("GET", "/v1/teams/acme/invites", INVITES)).body.invites.length, 1);
});

test("roles change, and a team always keeps an owner", async () => {
  await create({ name: "Solo" });
  const self = member("solo", "user:user_1");
  for (const r of [
    await call("PATCH", self, MEMBER, { body: { role: "member" } }),
    await call("DELETE", self, MEMBER),
  ]) {
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, "validation_failed");
  }
  await accept((await invite("solo")).body.code);
  const promoted = await call("PATCH", member("solo", "user:user_3"), MEMBER, { body: { role: "owner" } });
  assert.deepEqual([promoted.body.principal, promoted.body.role], ["user:user_3", "owner"]);
  assert.equal((await call("PATCH", self, MEMBER, { body: { role: "member" } })).body.role, "member");
  assert.equal((await me()).teams.find((t: any) => t.slug === "solo").role, "member");
  assert.equal((await call("PATCH", self, MEMBER, { body: { role: "admin" } })).status, 403);   // no longer an owner
  assert.equal((await call("PATCH", member("solo", "user:user_9"), MEMBER, { token: USERS.solo.token, body: { role: "owner" } })).status, 404);
  assert.equal((await call("PATCH", member("solo", "user:user_1"), MEMBER, { token: USERS.solo.token, body: { role: "admin" } })).status, 422);
});

test("delete is refused while the team has monitors or a live subscription, and removes everything else", async () => {
  await create({ name: "Solo" });
  const tok = await tokenFor("solo");
  const inv = await invite("solo");
  const m = { name: "Paused", network: "ethereum_mainnet", address: "0x" + "ab".repeat(20), events: ["event Paused(address account)"], severity: "HIGH", channels: [] };
  mock.seedMonitors("solo", [m]);
  const busy = await call("DELETE", "/v1/teams/solo", TEAM);
  assert.equal(busy.status, 409);
  assert.equal(busy.body.error.code, "team_not_empty");
  mock.seedMonitors("solo", []);

  const billing = { ...emptyBilling("solo"), customerId: "cus_1", ownerSubscriptionId: "sub_1", version: 3 };
  mock.stores.teams.billing.set("solo", { ...billing, ownerStatus: "active" });
  assert.equal((await call("DELETE", "/v1/teams/solo", TEAM)).status, 409);
  // An upgrade in progress is covered with a real Checkout attempt in teams-billing.test.ts.
  mock.stores.teams.billing.set("solo", { ...billing, ownerStatus: "canceled" });

  assert.equal((await call("DELETE", "/v1/teams/solo", TEAM)).status, 204);
  assert.equal((await call("GET", "/v1/teams/solo/members", MEMBERS)).status, 404);
  assert.equal((await call("GET", "/v1/me", "/v1/me", { token: tok.token })).status, 401);
  assert.equal((await accept(inv.body.code)).status, 404);
  assert.deepEqual((await me()).teams.map((t: any) => t.slug), ["acme"]);
  // The slug is not reused.
  assert.equal((await create({ name: "Solo" })).status, 422);
});

test("organization members are listed with kind org, can be removed by an owner, and never count as the last owner", async () => {
  await create({ name: "Solo" });
  mock.team("solo").members.push("org:org_01ACME");   // operators add organizations; the API cannot
  const list = (await call("GET", "/v1/teams/solo/members", MEMBERS)).body.members;
  assert.deepEqual(list.map((m: any) => [m.principal, m.kind, m.role, m.label, m.added_at]), [
    ["org:org_01ACME", "org", "owner", null, null], ["user:user_1", "user", "owner", null, list[1].added_at],
  ]);
  // The organization reads as an owner (no stored role), but the only person who owns the team still cannot leave.
  assert.equal((await call("DELETE", member("solo", "user:user_1"), MEMBER)).status, 422);
  assert.equal((await call("PATCH", member("solo", "org:org_01ACME"), MEMBER, { body: { role: "member" } })).body.kind, "org");
  assert.equal((await call("DELETE", member("solo", "org:org_01ACME"), MEMBER)).status, 204);
  assert.deepEqual((await call("GET", "/v1/teams/solo/members", MEMBERS)).body.members.map((m: any) => m.principal), ["user:user_1"]);
  assert.equal((await call("DELETE", member("solo", "org:org_01ACME"), MEMBER)).status, 404);
});

test("a personal team cannot be deleted, while a created team on the personal plan can", async () => {
  // The solo person's implicit personal team (u-<hash of the user id>).
  const personal = personalSlug(USERS.solo.id);
  const r = await call("DELETE", `/v1/teams/${personal}`, TEAM, { token: USERS.solo.token });
  assert.deepEqual([r.status, r.body.error.code, r.body.error.message], [422, "validation_failed", "a personal team cannot be deleted"]);
  assert.deepEqual((await me(USERS.solo.token)).teams.map((t: any) => [t.slug, t.role]), [[personal, "owner"]]);
  const shared = await create({ name: "Shared" }, USERS.solo.token);
  assert.equal(shared.body.plan, "personal");
  assert.equal((await call("DELETE", "/v1/teams/shared", TEAM, { token: USERS.solo.token })).status, 204);
});
});
