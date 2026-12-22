// Team management authorization edges: stored roles on a personal team, a
// session that came through an organization, and a deleted team's tokens. Against the production app.
import assert from "node:assert/strict";
import { createApp } from "../../src/app.js";
import { StaticTokenVerifier } from "../../src/auth/static.js";
import { ChainVerifier } from "../../src/auth/verifier.js";
import { assertMatchesContract } from "../../src/contract/openapi.js";
import { personalSlug } from "../../src/domain/personal.js";
import { startTestServer, USERS, type TestServer } from "../support/server.js";

const ORG = "org:org_01ACME";
/** A person signed in through the Acme organization: their session carries the org principal. */
const VIA_ORG = { token: "org-token", user: { id: "user_9", email: "org@example.com" }, principals: [ORG] };

describe("team management authorization", () => {
  let srv: TestServer;
  beforeEach(async () => {
    srv = await startTestServer({
      wrap: (deps) =>
        createApp({ ...deps, verifier: new ChainVerifier([deps.verifier, new StaticTokenVerifier([VIA_ORG])]) }),
    });
  });
  afterEach(async () => {
    await srv.close();
  });

  async function call(method: string, path: string, template: string, o: { token?: string; body?: unknown } = {}) {
    const res = await fetch(srv.url + path, {
      method,
      headers: {
        authorization: `Bearer ${o.token ?? USERS.dev.token}`,
        ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    });
    const text = await res.text();
    const body = text ? JSON.parse(text) : undefined;
    assertMatchesContract(method, template, res.status, body);
    return { status: res.status, body };
  }
  const INVITES = "/v1/teams/{team}/invites";
  const MEMBER = "/v1/teams/{team}/members/{principal}";
  const member = (team: string, principal: string) => `/v1/teams/${team}/members/${encodeURIComponent(principal)}`;
  const invite = (team: string, body: unknown = {}, token?: string) =>
    call("POST", `/v1/teams/${team}/invites`, INVITES, { body, token });
  const accept = (code: string, token: string) =>
    call("POST", "/v1/invites/accept", "/v1/invites/accept", { body: { code }, token });
  const roleIn = async (team: string, token: string) =>
    (await call("GET", "/v1/me", "/v1/me", { token })).body.teams.find((t: any) => t.slug === team)?.role;
  const orgAsMember = async () => {
    await srv.stores.teams.addMember("acme", ORG);
    const r = await call("PATCH", member("acme", ORG), MEMBER, { body: { role: "member" } });
    assert.equal(r.body.role, "member");
  };

  it("honours a stored demotion of the person whose personal team it is", async () => {
    const personal = personalSlug(USERS.solo.id);
    const code = (await invite(personal, { role: "owner" }, USERS.solo.token)).body.code;
    assert.equal((await accept(code, USERS.solo2.token)).status, 200);
    const demoted = await call("PATCH", member(personal, `user:${USERS.solo.id}`), MEMBER, {
      token: USERS.solo2.token,
      body: { role: "member" },
    });
    assert.equal(demoted.body.role, "member");
    assert.equal(await roleIn(personal, USERS.solo.token), "member");
    const refused = await invite(personal, {}, USERS.solo.token);
    assert.deepEqual([refused.status, refused.body.error.code], [403, "forbidden"]);
    const portal = await call("POST", `/v1/teams/${personal}/billing-portal`, "/v1/teams/{team}/billing-portal", {
      token: USERS.solo.token,
    });
    assert.deepEqual([portal.status, portal.body.error.code], [403, "forbidden"]);
  });

  it("refuses a member who came through an organization removing that organization", async () => {
    await orgAsMember();
    const r = await call("DELETE", member("acme", ORG), MEMBER, { token: VIA_ORG.token });
    assert.deepEqual([r.status, r.body.error.code], [403, "forbidden"]);
    const members = (await call("GET", "/v1/teams/acme/members", "/v1/teams/{team}/members")).body.members;
    assert.ok(members.some((m: any) => m.principal === ORG));
  });

  it("returns the team to a person who belongs through an organization, and leaves the code open", async () => {
    await orgAsMember();
    const created = (await invite("acme", { role: "owner" })).body;
    const r = await accept(created.code, VIA_ORG.token);
    assert.deepEqual([r.status, r.body.slug, r.body.role], [200, "acme", "member"]);
    const open = (await call("GET", "/v1/teams/acme/invites", INVITES)).body.invites;
    assert.deepEqual(
      open.map((i: any) => i.id),
      [created.id],
    );
    const members = (await call("GET", "/v1/teams/acme/members", "/v1/teams/{team}/members")).body.members;
    assert.ok(!members.some((m: any) => m.principal === `user:${VIA_ORG.user.id}`));
  });

  it("answers 404 to a channel create whose team is deleted while its secret is encrypted", async () => {
    await call("POST", "/v1/teams", "/v1/teams", { body: { name: "Harbor" } });
    const real = srv.cipher.encrypt.bind(srv.cipher);
    let deleted = 0;
    srv.cipher.encrypt = async (secret, ctx) => {
      if (!deleted++) assert.equal((await call("DELETE", "/v1/teams/harbor", "/v1/teams/{team}")).status, 204);
      return real(secret, ctx);
    };
    const r = await call("POST", "/v1/teams/harbor/channels", "/v1/teams/{team}/channels", {
      body: { name: "late", type: "discord", secret: "https://discord.com/api/webhooks/1/late" },
    });
    assert.deepEqual([r.status, r.body.error.code], [404, "not_found"]);
    assert.equal(await srv.stores.teams.channelSecret("harbor", "late"), null);
  });

  it("stops a deleted team's tokens authenticating even when revoking them fails", async () => {
    await call("POST", "/v1/teams", "/v1/teams", { body: { name: "Harbor" } });
    const token = (
      await call("POST", "/v1/teams/harbor/tokens", "/v1/teams/{team}/tokens", { body: { name: "ci" } })
    ).body.token;
    assert.equal((await call("GET", "/v1/me", "/v1/me", { token })).status, 200);
    srv.stores.tokens.revokeToken = async () => {
      throw new Error("revocation sweep failed");
    };
    // The tombstone commits, then the sweep fails: an undocumented 500, so fetched without the contract check.
    const failed = await fetch(`${srv.url}/v1/teams/harbor`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${USERS.dev.token}` },
    });
    assert.equal(failed.status, 500);
    assert.equal((await call("GET", "/v1/me", "/v1/me", { token })).status, 401);
  });
});
