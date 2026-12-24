import { personalSlug } from "../../src/domain/personal.js";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { buildApp, loadConfig, MIN_STATIC_TOKEN_LENGTH } from "../../src/config.js";
import { handler, loadLambdaConfig, toApiRequest, toLambdaResult } from "../../src/lambda.js";
import { LocalKeyCipher } from "../../src/secrets/cipher.js";
import { assertMatchesContract } from "../../src/contract/openapi.js";

const TOKEN = "t".repeat(MIN_STATIC_TOKEN_LENGTH);
const base = {
  LOOKOUT_STORE: "memory",
  LOOKOUT_TOKEN: TOKEN,
  LOOKOUT_TOKEN_USER_ID: "ci",
  LOOKOUT_TOKEN_EMAIL: "ci@example.com",
  LOOKOUT_OAUTH_ISSUER: "https://auth.example",
  LOOKOUT_OAUTH_DEVICE_AUTHORIZATION_ENDPOINT: "https://auth.example/device",
  LOOKOUT_OAUTH_TOKEN_ENDPOINT: "https://auth.example/token",
  LOOKOUT_SECRET_KEY: randomBytes(32).toString("base64"),
};

describe("configuration", () => {
  it("loads a memory configuration with defaults", () => {
    const c = loadConfig(base);
    assert.deepEqual(c.networks, ["ethereum_mainnet"]);
    assert.equal(c.planTtlMs, 3600_000);
    assert.equal(c.jwt, undefined);
    assert.deepEqual(c.staticToken?.principals, []);
  });

  it("names every missing variable for dynamodb", () => {
    assert.throws(
      () => loadConfig({ ...base, LOOKOUT_STORE: "dynamodb" }),
      /LOOKOUT_TEAMS_TABLE, LOOKOUT_PLANS_TABLE, LOOKOUT_ALERTS_TABLE/,
    );
  });

  it("refuses a short static token, a bad key and no verifier", () => {
    assert.throws(() => loadConfig({ ...base, LOOKOUT_TOKEN: "short" }), /at least/);
    assert.throws(() => loadConfig({ ...base, LOOKOUT_SECRET_KEY: "abc" }), /32 bytes/);
    assert.throws(
      () => loadConfig({ ...base, LOOKOUT_TOKEN: undefined }),
      /LOOKOUT_TOKEN, LOOKOUT_WORKOS_CLIENT_ID or LOOKOUT_JWT_ISSUER/,
    );
  });

  it("reads LOOKOUT_MAX_UNCLAIMED_TEAMS as a non-negative integer", () => {
    assert.equal(loadConfig(base).maxUnclaimedTeams, undefined);
    assert.equal(loadConfig({ ...base, LOOKOUT_MAX_UNCLAIMED_TEAMS: "20" }).maxUnclaimedTeams, 20);
    // An empty variable means unset, as for the neighbouring ones (infra passes "" when it has no value).
    assert.equal(loadConfig({ ...base, LOOKOUT_MAX_UNCLAIMED_TEAMS: "" }).maxUnclaimedTeams, undefined);
    for (const v of ["-1", "x"]) {
      assert.throws(() => loadConfig({ ...base, LOOKOUT_MAX_UNCLAIMED_TEAMS: v }), /LOOKOUT_MAX_UNCLAIMED_TEAMS/, v);
    }
  });

  it("reads the per-address sign-up count and window as positive integers, unset by default", () => {
    const c = loadConfig(base);
    assert.equal(c.signupsPerAddress, undefined);
    assert.equal(c.signupWindowMs, undefined);
    const set = loadConfig({ ...base, LOOKOUT_SIGNUPS_PER_ADDRESS: "3", LOOKOUT_SIGNUP_WINDOW_SECONDS: "86400" });
    assert.equal(set.signupsPerAddress, 3);
    assert.equal(set.signupWindowMs, 86_400_000);
    const empty = loadConfig({ ...base, LOOKOUT_SIGNUPS_PER_ADDRESS: "", LOOKOUT_SIGNUP_WINDOW_SECONDS: "" });
    assert.equal(empty.signupsPerAddress, undefined);
    assert.equal(empty.signupWindowMs, undefined);
    for (const v of ["0", "-1", "1.5", "x"]) {
      assert.throws(() => loadConfig({ ...base, LOOKOUT_SIGNUPS_PER_ADDRESS: v }), /LOOKOUT_SIGNUPS_PER_ADDRESS/, v);
      assert.throws(
        () => loadConfig({ ...base, LOOKOUT_SIGNUP_WINDOW_SECONDS: v }),
        /LOOKOUT_SIGNUP_WINDOW_SECONDS/,
        v,
      );
    }
  });

  it("the app built from it applies the configured per-address limit to POST /v1/signup", async () => {
    const env = { ...base, LOOKOUT_MAX_UNCLAIMED_TEAMS: "10", LOOKOUT_SIGNUPS_PER_ADDRESS: "1" };
    const app = buildApp(loadConfig(env));
    const signup = (sourceIp: string) =>
      app({ method: "POST", path: "/v1/signup", query: new URLSearchParams(), headers: {}, body: undefined, sourceIp });
    assert.equal((await signup("203.0.113.1")).status, 201);
    const second = await signup("203.0.113.1");
    assert.equal(second.status, 429);
    assert.equal(JSON.parse(second.body!).error.details.reason, "ip");
    assert.equal((await signup("203.0.113.2")).status, 201);
  });

  it("a JWT issuer needs its JWKS URL and an audience or client id", () => {
    assert.throws(() => loadConfig({ ...base, LOOKOUT_JWT_ISSUER: "https://i" }), /LOOKOUT_JWKS_URL/);
    const jwt = { ...base, LOOKOUT_JWT_ISSUER: "https://i", LOOKOUT_JWKS_URL: "https://i/jwks" };
    assert.throws(() => loadConfig(jwt), /LOOKOUT_JWT_AUDIENCE or LOOKOUT_JWT_CLIENT_ID/);
    const c = loadConfig({ ...jwt, LOOKOUT_JWT_CLIENT_ID: "client_1" });
    assert.equal(c.jwt?.jwksUrl, "https://i/jwks");
    assert.equal(c.jwt?.clientId, "client_1");
  });
});

describe("MCP configuration", () => {
  const DOMAIN = "https://lookout.authkit.example";
  const env = { ...base, LOOKOUT_WORKOS_CLIENT_ID: "client_01ABC", LOOKOUT_MCP_AUTHKIT_DOMAIN: DOMAIN };
  const metadata = (path: string) => ({
    method: "GET",
    path,
    query: new URLSearchParams(),
    headers: {},
    body: undefined,
  });

  it("is off without an AuthKit domain: every MCP path is a 404", async () => {
    const config = loadConfig(base);
    assert.equal(config.mcp, undefined);
    const app = buildApp(config);
    for (const path of ["/mcp", "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      assert.equal((await app(metadata(path))).status, 404, path);
    }
  });

  it("serves the MCP paths beside the API when the domain is set", async () => {
    const config = loadConfig({ ...env, LOOKOUT_OAUTH_ISSUER: "https://api.example/" });
    assert.deepEqual(config.mcp, {
      publicUrl: "https://api.example",
      authkitDomain: DOMAIN,
      workosClientId: "client_01ABC",
      workosApiUrl: "https://api.workos.com",
    });
    const app = buildApp(config);
    assert.equal((await app(metadata("/.well-known/oauth-protected-resource/mcp"))).status, 200);
    assert.equal((await app(metadata("/mcp"))).status, 401);
    assert.equal((await app(metadata("/.well-known/oauth-authorization-server"))).status, 200);
  });

  it("needs a WorkOS client id and an https origin", () => {
    assert.throws(() => loadConfig({ ...env, LOOKOUT_WORKOS_CLIENT_ID: undefined }), /LOOKOUT_WORKOS_CLIENT_ID/);
    for (const bad of ["http://lookout.authkit.example", `${DOMAIN}/`, `${DOMAIN}/path`, `${DOMAIN}?a`, "lookout"]) {
      assert.throws(() => loadConfig({ ...env, LOOKOUT_MCP_AUTHKIT_DOMAIN: bad }), /LOOKOUT_MCP_AUTHKIT_DOMAIN/, bad);
    }
  });
});

describe("WorkOS configuration", () => {
  const { LOOKOUT_TOKEN: _t, ...rest } = base;
  const { LOOKOUT_OAUTH_DEVICE_AUTHORIZATION_ENDPOINT: _d, LOOKOUT_OAUTH_TOKEN_ENDPOINT: _e, ...minimal } = rest;
  const env = { ...minimal, LOOKOUT_WORKOS_CLIENT_ID: "client_01ABC" };

  it("derives the verifier and the discovery document from the client id", () => {
    const c = loadConfig(env);
    assert.deepEqual(c.jwt, {
      issuer: "https://api.workos.com/user_management/client_01ABC",
      jwksUrl: "https://api.workos.com/sso/jwks/client_01ABC",
      audience: undefined,
      clientId: "client_01ABC",
      orgClaim: undefined,
      emailClaim: undefined,
    });
    // The discovery document is this API's own: its issuer is never WorkOS's.
    assert.deepEqual(c.oauth, {
      issuer: "https://auth.example",
      device_authorization_endpoint: "https://api.workos.com/user_management/authorize/device",
      token_endpoint: "https://api.workos.com/user_management/authenticate",
      client_id: "client_01ABC",
    });
  });

  it("an explicit variable overrides a derived value, and the API URL is configurable", () => {
    const c = loadConfig({
      ...env,
      LOOKOUT_WORKOS_API_URL: "https://workos.example/",
      LOOKOUT_JWKS_URL: "https://keys.example/jwks",
      LOOKOUT_OAUTH_TOKEN_ENDPOINT: "https://auth.example/token",
    });
    assert.equal(c.jwt?.issuer, "https://workos.example/user_management/client_01ABC");
    assert.equal(c.jwt?.jwksUrl, "https://keys.example/jwks");
    assert.equal(c.oauth.token_endpoint, "https://auth.example/token");
    assert.equal(c.oauth.device_authorization_endpoint, "https://workos.example/user_management/authorize/device");
    assert.equal(c.oauth.client_id, "client_01ABC");
    assert.equal(loadConfig({ ...env, LOOKOUT_OAUTH_CLIENT_ID: "dalmatian-cli" }).oauth.client_id, "dalmatian-cli");
  });

  it("LOOKOUT_OAUTH_CLIENT_ID is printable ASCII with no whitespace", () => {
    for (const bad of ["lookout cli", "lookout\tcli", "lookout-clï"]) {
      assert.throws(() => loadConfig({ ...env, LOOKOUT_OAUTH_CLIENT_ID: bad }), /LOOKOUT_OAUTH_CLIENT_ID/);
    }
  });

  it("LOOKOUT_OAUTH_ISSUER is this API's https URL with no query or fragment", () => {
    assert.equal(
      loadConfig({ ...env, LOOKOUT_OAUTH_ISSUER: "https://lookout.example" }).oauth.issuer,
      "https://lookout.example",
    );
    for (const bad of [
      "http://lookout.example",
      "http://127.0.0.1:48611",
      "http://localhost",
      "http://[::1]:8080",
      "https://lookout.example?x=1",
      "https://lookout.example#f",
      "not a url",
    ]) {
      assert.throws(() => loadConfig({ ...env, LOOKOUT_OAUTH_ISSUER: bad }), /LOOKOUT_OAUTH_ISSUER/, bad);
    }
  });

  it("a plain-http loopback issuer is accepted only by the local entry points", () => {
    const local = { allowLoopbackIssuer: true };
    const loopback = { ...env, LOOKOUT_OAUTH_ISSUER: "http://127.0.0.1:48611" };
    assert.equal(loadConfig(loopback, local).oauth.issuer, "http://127.0.0.1:48611");
    assert.throws(() => loadConfig({ ...env, LOOKOUT_OAUTH_ISSUER: "http://lookout.example" }, local), /https/);
  });

  it("refuses a malformed client id", () => {
    assert.throws(() => loadConfig({ ...env, LOOKOUT_WORKOS_CLIENT_ID: "client_1/../x" }), /client_<id>/);
  });

  it("the example WorkOS file has a client id to fill in and no issuer", () => {
    const file = readFileSync("config/workos.env.example", "utf8");
    assert.match(file, /^LOOKOUT_WORKOS_CLIENT_ID=client_REPLACE_ME$/m);
    // The issuer is injected at deploy time; left empty here, startup refuses the file alone.
    assert.match(file, /^LOOKOUT_OAUTH_ISSUER=$/m);
  });
});

describe("LocalKeyCipher", () => {
  const c = new LocalKeyCipher(randomBytes(32));
  const ctx = { team: "acme", channel: "ops" };
  it("round-trips and never stores the plaintext", async () => {
    const ct = await c.encrypt("https://hooks.example/x", ctx);
    assert.ok(!ct.includes("hooks"));
    assert.notEqual(ct, await c.encrypt("https://hooks.example/x", ctx));
    assert.equal(await c.decrypt(ct, ctx), "https://hooks.example/x");
  });
  it("a ciphertext moved to another channel or tampered with fails", async () => {
    const ct = await c.encrypt("s", ctx);
    await assert.rejects(c.decrypt(ct, { team: "acme", channel: "other" }));
    await assert.rejects(c.decrypt(ct, { team: "globex", channel: "ops" }));
    const parts = ct.split(":");
    // Flip one bit: a fixed value would sometimes be the ciphertext itself.
    const sealed = Buffer.from(parts[3], "base64");
    sealed[0] ^= 1;
    parts[3] = sealed.toString("base64");
    await assert.rejects(c.decrypt(parts.join(":"), ctx));
    await assert.rejects(new LocalKeyCipher(randomBytes(32)).decrypt(ct, ctx));
  });
});

describe("Lambda adapter", () => {
  it("requires an https issuer: no loopback http allowance in Lambda", () => {
    for (const issuer of ["http://127.0.0.1:48611", "http://localhost", "http://lookout.example"]) {
      assert.throws(() => loadLambdaConfig({ ...base, LOOKOUT_OAUTH_ISSUER: issuer }), /https/, issuer);
    }
    assert.equal(loadLambdaConfig(base).oauth.issuer, "https://auth.example");
  });

  const event = (o: Partial<APIGatewayProxyEventV2> & { method?: string }): APIGatewayProxyEventV2 =>
    ({
      version: "2.0",
      routeKey: "$default",
      rawPath: o.rawPath ?? "/",
      rawQueryString: o.rawQueryString ?? "",
      headers: o.headers ?? {},
      body: o.body,
      isBase64Encoded: o.isBase64Encoded ?? false,
      requestContext: { http: { method: o.method ?? "GET" } } as any,
    }) as APIGatewayProxyEventV2;

  it("maps the raw path, query, headers and a base64 body", () => {
    const r = toApiRequest(
      event({
        method: "POST",
        rawPath: "/v1/teams/ac%6De/plan",
        rawQueryString: "since=24h",
        headers: { Authorization: "Bearer x" },
        body: Buffer.from('{"a":1}').toString("base64"),
        isBase64Encoded: true,
      }),
    );
    assert.equal(r.path, "/v1/teams/ac%6De/plan");
    assert.equal(r.query.get("since"), "24h");
    assert.equal(r.headers.authorization, "Bearer x");
    assert.equal(r.body, '{"a":1}');
  });

  it("restores the Cookie header, which payload 2.0 moves out of the headers", () => {
    assert.equal(toApiRequest({ ...event({}), cookies: ["a=1", "b=2"] }).headers.cookie, "a=1; b=2");
    assert.equal(toApiRequest(event({})).headers.cookie, undefined);
  });

  it("returns a cookie in payload 2.0's own field, not among the headers", () => {
    const headers = { location: "/x", "set-cookie": "a=1; Path=/" };
    assert.deepEqual(toLambdaResult({ status: 302, headers }), {
      statusCode: 302,
      headers: { location: "/x" },
      cookies: ["a=1; Path=/"],
      body: "",
    });
    assert.deepEqual(toLambdaResult({ status: 200, headers: {}, body: "b" }), {
      statusCode: 200,
      headers: {},
      body: "b",
    });
  });

  it("keeps the body's exact bytes in rawBody, from a text body and from a base64 one", () => {
    // Stripe signs the bytes it sent; a JSON event arrives as text, and anything API Gateway treats as binary as base64.
    const bytes = Buffer.concat([
      Buffer.from('{"note":"caf\u00e9 \u2014",  "x":1}\n'),
      Buffer.from([0xe2, 0x9c, 0x93]),
    ]);
    const text = toApiRequest(event({ method: "POST", body: bytes.toString("utf8") }));
    assert.ok(text.rawBody?.equals(bytes));
    const b64 = toApiRequest(event({ method: "POST", body: bytes.toString("base64"), isBase64Encoded: true }));
    assert.ok(b64.rawBody?.equals(bytes));
    assert.equal(b64.body, bytes.toString("utf8"));
    assert.equal(toApiRequest(event({ method: "POST" })).rawBody, undefined);
  });

  it("serves requests from the environment's configuration", async () => {
    const saved = { ...process.env };
    Object.assign(process.env, base);
    try {
      const wk = await handler(event({ rawPath: "/.well-known/oauth-authorization-server" }));
      assert.equal(wk.statusCode, 200);
      assert.equal(JSON.parse(wk.body!).token_endpoint, "https://auth.example/token");
      const me = await handler(event({ rawPath: "/v1/me", headers: { authorization: `Bearer ${TOKEN}` } }));
      assert.equal(me.statusCode, 200);
      // "ci" is in no team, so /v1/me lists its personal team.
      assert.deepEqual(JSON.parse(me.body!), {
        user: { id: "ci", email: "ci@example.com" },
        teams: [
          {
            slug: personalSlug("ci"),
            name: "Personal",
            plan: "personal",
            monitors: { current: 0, limit: 10 },
            role: "owner",
          },
        ],
      });
      assert.equal((await handler(event({ rawPath: "/v1/me" }))).statusCode, 401);
    } finally {
      process.env = saved;
    }
  });
});

describe("discovery document", () => {
  const { LOOKOUT_OAUTH_ISSUER: _i, ...noIssuer } = base;
  const get = async (env: Record<string, string | undefined>, headers: Record<string, string>) => {
    const app = buildApp(loadConfig(env));
    const r = await app({
      method: "GET",
      path: "/.well-known/oauth-authorization-server",
      query: new URLSearchParams(),
      headers,
      body: undefined,
    });
    return { status: r.status, body: r.body ? JSON.parse(r.body) : undefined };
  };

  it("is this API's metadata: the configured issuer, the provider's endpoints, the device grant and no client auth", async () => {
    const r = await get({ ...base, LOOKOUT_OAUTH_ISSUER: "https://lookout.example" }, { host: "ignored.example" });
    assert.deepEqual(r, {
      status: 200,
      body: {
        issuer: "https://lookout.example",
        device_authorization_endpoint: "https://auth.example/device",
        token_endpoint: "https://auth.example/token",
        response_types_supported: [],
        grant_types_supported: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
      },
    });
  });

  it("names the configured client id, and leaves it out when none is configured", async () => {
    const r = await get({ ...base, LOOKOUT_OAUTH_CLIENT_ID: "dalmatian-cli" }, {});
    assert.equal(r.status, 200);
    assert.equal(r.body.client_id, "dalmatian-cli");
    assertMatchesContract("GET", "/.well-known/oauth-authorization-server", 200, r.body);
    assert.ok(!("client_id" in (await get(base, {})).body), "no client id configured, none published");
  });

  it("needs a configured issuer: a request's Host header never becomes the issuer", async () => {
    assert.throws(() => loadConfig(noIssuer), /missing configuration: LOOKOUT_OAUTH_ISSUER/);
    const r = await get(base, { host: "evil.example", "x-forwarded-proto": "http" });
    assert.equal(r.body.issuer, "https://auth.example");
  });
});
