import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { JwtVerifier } from "../../src/auth/jwt.js";
import { loadConfig } from "../../src/config.js";
import { StaticTokenVerifier } from "../../src/auth/static.js";
import { ChainVerifier, orgPrincipal } from "../../src/auth/verifier.js";
import { listen } from "../../src/http.js";
import { startTestServer } from "../support/server.js";

// The shape of a WorkOS User Management access token.
const CLIENT = "client_test";
const ISSUER = `https://api.workos.com/user_management/${CLIENT}`;

async function keys() {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  return { privateKey, jwks: createLocalJWKSet({ keys: [jwk] }) };
}

function token(
  privateKey: CryptoKey,
  claims: Record<string, unknown>,
  o: { issuer?: string; exp?: string | number; sub?: string } = {},
) {
  return new SignJWT({ client_id: CLIENT, ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(o.issuer ?? ISSUER)
    .setSubject(o.sub ?? "user_01H")
    .setIssuedAt()
    .setExpirationTime(o.exp ?? "5m")
    .sign(privateKey);
}

describe("StaticTokenVerifier", () => {
  const v = new StaticTokenVerifier([
    { token: "a".repeat(32), user: { id: "ci", email: "ci@example.com" }, principals: ["org:org_1"] },
  ]);
  it("maps the token to its identity and principals", async () => {
    assert.deepEqual(await v.verify("a".repeat(32)), {
      id: "ci",
      email: "ci@example.com",
      principals: ["user:ci", "org:org_1"],
    });
  });
  it("refuses any other token, including a prefix", async () => {
    assert.equal(await v.verify("a".repeat(31)), null);
    assert.equal(await v.verify("b".repeat(32)), null);
    assert.equal(await v.verify(""), null);
  });
});

describe("JwtVerifier (WorkOS-shaped)", () => {
  it("accepts a signed token and maps sub, email and org_id", async () => {
    const { privateKey, jwks } = await keys();
    const v = new JwtVerifier({ issuer: ISSUER, jwksUrl: "https://unused.invalid", keys: jwks, clientId: CLIENT });
    const id = await v.verify(await token(privateKey, { org_id: "org_01H", email: "dev@example.com" }));
    assert.deepEqual(id, { id: "user_01H", email: "dev@example.com", principals: ["user:user_01H", "org:org_01H"] });
  });

  it("reads a configured claim name, and an absent email is empty", async () => {
    const { privateKey, jwks } = await keys();
    const v = new JwtVerifier({
      issuer: ISSUER,
      jwksUrl: "x:",
      keys: jwks,
      clientId: CLIENT,
      orgClaim: "organization",
    });
    const id = await v.verify(await token(privateKey, { organization: "org_2" }));
    assert.deepEqual(id, { id: "user_01H", email: "", principals: ["user:user_01H", "org:org_2"] });
  });

  it("refuses a wrong issuer, an expired token, a foreign key and a non-JWT", async () => {
    const { privateKey, jwks } = await keys();
    const other = await keys();
    const v = new JwtVerifier({ issuer: ISSUER, jwksUrl: "x:", keys: jwks, clientId: CLIENT });
    assert.equal(await v.verify(await token(privateKey, {}, { issuer: "https://evil.example" })), null);
    assert.equal(await v.verify(await token(privateKey, {}, { exp: Math.floor(Date.now() / 1000) - 3600 })), null);
    assert.equal(await v.verify(await token(other.privateKey, {})), null);
    assert.equal(await v.verify("test-token"), null);
    assert.equal(await v.verify("a.b.c"), null);
  });

  it("throws when the key set cannot be used, rather than calling a good token bad", async () => {
    const { privateKey } = await keys();
    const good = await token(privateKey, {});
    for (const [status, body] of [
      [503, "down"],
      [200, "not json"],
      [200, "{}"],
    ] as const) {
      const server = createServer((_, res) => void res.writeHead(status).end(body));
      const { url, close } = await listen(server);
      try {
        const v = new JwtVerifier({ issuer: ISSUER, jwksUrl: url, clientId: CLIENT });
        await assert.rejects(v.verify(good), `${status} ${body}`);
      } finally {
        await close();
      }
    }
  });

  it("binds tokens to this API by client_id or audience", async () => {
    const { privateKey, jwks } = await keys();
    assert.throws(() => new JwtVerifier({ issuer: ISSUER, jwksUrl: "x:", keys: jwks }), /audience or a client id/);
    const byClient = new JwtVerifier({ issuer: ISSUER, jwksUrl: "x:", keys: jwks, clientId: CLIENT });
    assert.equal(await byClient.verify(await token(privateKey, { client_id: "client_other_app" })), null);
    assert.equal(await byClient.verify(await token(privateKey, { client_id: undefined })), null);
    const byAud = new JwtVerifier({ issuer: ISSUER, jwksUrl: "x:", keys: jwks, audience: "lookout-api" });
    assert.ok(await byAud.verify(await token(privateKey, { aud: "lookout-api" })));
    assert.equal(await byAud.verify(await token(privateKey, { aud: "another-api" })), null);
    assert.equal(await byAud.verify(await token(privateKey, {})), null);
  });

  it("accepts a token with the live WorkOS claim set through the LOOKOUT_WORKOS_CLIENT_ID config", async () => {
    const { privateKey, jwks } = await keys();
    const config = loadConfig({
      LOOKOUT_STORE: "memory",
      LOOKOUT_WORKOS_CLIENT_ID: CLIENT,
      LOOKOUT_OAUTH_ISSUER: "https://lookout.example",
      LOOKOUT_SECRET_KEY: Buffer.alloc(32).toString("base64"),
    });
    const v = new JwtVerifier({ ...config.jwt!, keys: jwks });
    const live = {
      sid: "session_01H",
      jti: "01H",
      auth_time: Math.floor(Date.now() / 1000),
      org_id: "org_01H",
      role: "member",
      roles: ["member"],
      permissions: [],
    };
    const id = await v.verify(await token(privateKey, live));
    assert.deepEqual(id, { id: "user_01H", email: "", principals: ["user:user_01H", "org:org_01H"] });
    // A token naming the AuthKit domain as issuer is not one this API accepts.
    assert.equal(
      await v.verify(await token(privateKey, live, { issuer: "https://lookout-staging.authkit.app" })),
      null,
    );
  });

  it("refuses an agent's token only when told to", async () => {
    const { privateKey, jwks } = await keys();
    const opts = { issuer: ISSUER, jwksUrl: "x:", keys: jwks, clientId: CLIENT };
    const agent = await token(privateKey, { sub_profile: "ai_agent" });
    const strict = new JwtVerifier({ ...opts, refuseAgents: true });
    assert.equal(await strict.verify(agent), null);
    assert.ok(await strict.verify(await token(privateKey, {})));
    assert.ok(await new JwtVerifier(opts).verify(agent));
  });

  it("refuses an unsigned (alg none) token", async () => {
    const { jwks } = await keys();
    const v = new JwtVerifier({ issuer: ISSUER, jwksUrl: "x:", keys: jwks, clientId: CLIENT });
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const exp = Math.floor(Date.now() / 1000) + 300;
    assert.equal(await v.verify(`${b64({ alg: "none" })}.${b64({ iss: ISSUER, sub: "u", exp })}.`), null);
  });

  it("an org_id claim grants membership of a team that lists the org", async () => {
    const { privateKey, jwks } = await keys();
    const srv = await startTestServer({
      verifier: new ChainVerifier([
        new StaticTokenVerifier([{ token: "test-token", user: { id: "user_1", email: "dev@example.com" } }]),
        new JwtVerifier({ issuer: ISSUER, jwksUrl: "x:", keys: jwks, clientId: CLIENT }),
      ]),
    });
    try {
      await srv.stores.teams.addMember("globex", orgPrincipal("org_globex"));
      const get = async (tok: string, path: string) =>
        (await fetch(srv.url + path, { headers: { authorization: `Bearer ${tok}` } })).status;
      const jwt = await token(privateKey, { org_id: "org_globex", email: "g@example.com" });
      assert.equal(await get(jwt, "/v1/teams/globex/monitors"), 200);
      assert.equal(await get(jwt, "/v1/teams/acme/monitors"), 404);
      const outsider = await token(privateKey, { org_id: "org_other" });
      assert.equal(await get(outsider, "/v1/teams/globex/monitors"), 404);
      assert.equal(await get("test-token", "/v1/teams/acme/monitors"), 200);
      const me = await (await fetch(srv.url + "/v1/me", { headers: { authorization: `Bearer ${jwt}` } })).json();
      assert.deepEqual(
        (me as any).teams.map((t: any) => t.slug),
        ["globex"],
      );
    } finally {
      await srv.close();
    }
  });
});
