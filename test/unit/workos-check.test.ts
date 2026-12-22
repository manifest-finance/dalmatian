// `npm run check:workos` (scripts/workos-device-check.ts and scripts/lib/workos-check.ts):
// the happy path against the production app over node:http, the failure modes
// against small programmable servers, and the CLI itself as a child process.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import {
  apiBase,
  checkIdentity,
  clearOf,
  clientIdFromEnv,
  deviceSignIn,
  expectedEndpoints,
  readDiscovery,
  refresh,
  TEAM_TOKEN_REFUSAL,
  verificationUriFromEnv,
} from "../../scripts/lib/workos-check.js";
import { buildApp, loadConfig } from "../../src/config.js";
import { createHttpServer, listen, type Handler } from "../../src/http.js";
import { startTestServer, USERS, type TestServer } from "../support/server.js";

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
type Route = (req: { method: string; path: string; bearer?: string; body: string }) => Reply | undefined;

/** A server answering from `route`; it records every request it receives. */
async function fake(route: Route) {
  const calls: string[] = [];
  const bodies: string[] = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const path = (req.url ?? "").split("?")[0];
    calls.push(`${req.method} ${path}`);
    bodies.push(body);
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const r = route({ method: req.method!, path, bearer, body }) ?? { status: 404 };
    res.writeHead(r.status, { "content-type": "application/json", ...r.headers });
    res.end(r.body === undefined ? "" : typeof r.body === "string" ? r.body : JSON.stringify(r.body));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    calls,
    bodies,
    close: () =>
      new Promise<void>((ok) => {
        server.close(() => ok());
        server.closeAllConnections();
      }),
  };
}

const SECRET = "s3cr3t-credential-value";
const ID1 = "a".repeat(32);
const ID2 = "b".repeat(32);
const tokenValue = (id: string, secret = "x".repeat(43)) => `lkt_${id}_${secret}`;
const PERSON = "person-access-token";
const refusal = { error: { code: "validation_failed", message: TEAM_TOKEN_REFUSAL } };

/** True for the issue body the check must send: a name and the one-day expiry. */
const oneDay = (body: string) => {
  try {
    const b = JSON.parse(body);
    return typeof b.name === "string" && b.expires_in_days === 1;
  } catch {
    return false;
  }
};
/** The hand-revocation hint every unrevocable or failed-cleanup message ends with. */
const BY_HAND =
  "revoke it by hand: GET /v1/teams/acme/tokens as a person lists the team's tokens by name, then DELETE /v1/teams/acme/tokens/<id> as a person";
const RUN = "workos-check-[0-9a-f]{8}";
const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const badExpiry = { status: 400, body: { error: { code: "validation_failed", message: "expires_in_days" } } };

/**
 * A team-token API for one team, acme, that behaves like the real one unless an
 * override answers first. Overrides are keyed "METHOD path|person" or "|token".
 * Unlike the real API, it refuses an issue body without the one-day expiry, from
 * either caller, so a check that drops it fails here.
 */
function tokenApi(overrides: Record<string, () => Reply> = {}) {
  const revoked = new Set<string>();
  return fake(({ method, path, bearer, body }) => {
    if (method === "POST" && path === "/v1/teams/acme/tokens" && !oneDay(body)) return badExpiry;
    const who = bearer === PERSON ? "person" : bearer?.startsWith("lkt_") ? "token" : "none";
    const o = overrides[`${method} ${path}|${who}`];
    if (o) return o();
    const tokenId = bearer?.slice(4, 36) ?? "";
    if (who === "none") return { status: 401, body: { error: { code: "unauthorized", message: "no" } } };
    if (who === "token" && revoked.has(tokenId))
      return { status: 401, body: { error: { code: "unauthorized", message: "no" } } };
    if (method === "GET" && path === "/v1/me") {
      return who === "person"
        ? { status: 200, body: { user: { id: "user_1", email: "" }, teams: [{ slug: "acme" }] } }
        : { status: 200, body: { user: { id: `token:${tokenId}`, email: "" }, teams: [{ slug: "acme" }] } };
    }
    if (path === "/v1/teams/acme/tokens" && who === "token") return { status: 422, body: refusal };
    if (method === "POST" && path === "/v1/teams/acme/tokens") {
      return { status: 201, body: { id: ID1, name: "workos-check", token: tokenValue(ID1) } };
    }
    const del = /^\/v1\/teams\/acme\/tokens\/([0-9a-f]{32})$/.exec(path);
    if (method === "DELETE" && del) {
      revoked.add(del[1]);
      return { status: 204 };
    }
    return undefined;
  });
}

describe("check:workos", () => {
  describe("argument and environment rules", () => {
    it("accepts https and loopback http, and drops a trailing slash", () => {
      assert.equal(
        apiBase("https://abc.execute-api.us-east-2.amazonaws.com/"),
        "https://abc.execute-api.us-east-2.amazonaws.com",
      );
      assert.equal(apiBase("http://127.0.0.1:48611"), "http://127.0.0.1:48611");
    });

    it("refuses bad URLs without echoing them", () => {
      for (const bad of [
        "",
        `http://${SECRET}.example.com`,
        `https://x.example/?t=${SECRET}`,
        "https://x.example/?",
        "https://x.example/path?",
        `https://u:${SECRET}@x.example`,
        SECRET,
      ]) {
        assert.throws(
          () => apiBase(bad),
          (e: Error) => !e.message.includes(SECRET) && e.message.startsWith("--api must"),
        );
      }
    });

    it("takes the verification URL from the environment file: https, no query", () => {
      assert.equal(verificationUriFromEnv({}), undefined);
      assert.equal(
        verificationUriFromEnv({ LOOKOUT_CHECK_VERIFICATION_URI: "https://x.authkit.app/device" }),
        "https://x.authkit.app/device",
      );
      for (const bad of [`https://x.example/device?code=${SECRET}`, "http://127.0.0.1:1/device", "not a url"]) {
        assert.throws(
          () => verificationUriFromEnv({ LOOKOUT_CHECK_VERIFICATION_URI: bad }),
          (e: Error) => e.message.startsWith("LOOKOUT_CHECK_VERIFICATION_URI must") && !e.message.includes(SECRET),
        );
      }
    });

    it("tells a printable value from one overlapping a credential", () => {
      assert.ok(clearOf(ID1, [PERSON, "x".repeat(43)]));
      assert.ok(!clearOf(ID2, [`${ID2}yyyyyyyyyyy`]));
      assert.ok(!clearOf(`a-${SECRET}-b`, [SECRET]));
      assert.ok(clearOf("ABCD-EFGH", ["short", undefined]));
    });

    it("selects the client id and the identity provider endpoints as src/config.ts does", () => {
      assert.equal(clientIdFromEnv({ LOOKOUT_WORKOS_CLIENT_ID: "client_a", LOOKOUT_JWT_CLIENT_ID: "b" }), "b");
      assert.deepEqual(expectedEndpoints({ LOOKOUT_WORKOS_CLIENT_ID: "client_A1" }), {
        device_authorization_endpoint: "https://api.workos.com/user_management/authorize/device",
        token_endpoint: "https://api.workos.com/user_management/authenticate",
      });
      assert.throws(() => expectedEndpoints({}), /names no identity provider endpoints/);
      assert.throws(
        () =>
          expectedEndpoints({
            LOOKOUT_OAUTH_DEVICE_AUTHORIZATION_ENDPOINT: "http://idp.example/d",
            LOOKOUT_OAUTH_TOKEN_ENDPOINT: "https://idp.example/t",
          }),
        /device authorization endpoint must be https/,
      );
    });
  });

  describe("discovery", () => {
    const servers: { close(): Promise<void> }[] = [];
    afterEach(async () => {
      await Promise.all(servers.splice(0).map((s) => s.close()));
    });
    const ep = {
      device_authorization_endpoint: "https://idp.example/device",
      token_endpoint: "https://idp.example/token",
    };
    async function discoveryServer(doc: (url: string) => unknown) {
      let self = "";
      const s = await fake(({ path }) =>
        path === "/.well-known/oauth-authorization-server" ? { status: 200, body: doc(self) } : undefined,
      );
      self = s.url;
      servers.push(s);
      return s;
    }

    it("accepts the API's own issuer and the environment's endpoints", async () => {
      const s = await discoveryServer((url) => ({ issuer: url, ...ep }));
      assert.deepEqual(await readDiscovery(s.url, ep), ep);
    });

    it("refuses another issuer or another provider, without echoing either", async () => {
      const other = await discoveryServer(() => ({ issuer: `https://${SECRET}.example`, ...ep }));
      await assert.rejects(
        readDiscovery(other.url, ep),
        (e: Error) => /issuer is not the API URL/.test(e.message) && !e.message.includes(SECRET),
      );
      const idp = await discoveryServer((url) => ({
        issuer: url,
        ...ep,
        token_endpoint: `https://evil.example/${SECRET}`,
      }));
      await assert.rejects(
        readDiscovery(idp.url, ep),
        (e: Error) => /token endpoint is not the environment's/.test(e.message) && !e.message.includes(SECRET),
      );
      const device = await discoveryServer((url) => ({
        issuer: url,
        ...ep,
        device_authorization_endpoint: `https://evil.example/${SECRET}`,
      }));
      await assert.rejects(
        readDiscovery(device.url, ep),
        (e: Error) =>
          /device authorization endpoint is not the environment's/.test(e.message) && !e.message.includes(SECRET),
      );
    });

    it("refuses a redirect instead of following it", async () => {
      const target = await discoveryServer((url) => ({ issuer: url, ...ep }));
      const redirector = await fake(() => ({
        status: 302,
        headers: { location: `${target.url}/.well-known/oauth-authorization-server` },
      }));
      servers.push(redirector);
      await assert.rejects(readDiscovery(redirector.url, ep), /refused a redirect \(HTTP 302\)/);
      assert.deepEqual(target.calls, []);
    });
  });

  describe("identity provider", () => {
    const servers: { close(): Promise<void> }[] = [];
    afterEach(async () => {
      await Promise.all(servers.splice(0).map((s) => s.close()));
    });

    it("refuses a redirect before the refresh token reaches another server", async () => {
      const target = await fake(() => ({ status: 200, body: { access_token: "x" } }));
      const idp = await fake(() => ({ status: 307, headers: { location: `${target.url}/token` } }));
      servers.push(target, idp);
      const ep = { device_authorization_endpoint: `${idp.url}/device`, token_endpoint: `${idp.url}/token` };
      await assert.rejects(refresh(ep, "client", SECRET), /refresh: refused a redirect \(HTTP 307\)/);
      assert.deepEqual(target.calls, []);
    });

    it("reports only known OAuth error codes, never the provider's text", async () => {
      const idp = await fake(({ path }) =>
        path === "/known"
          ? { status: 400, body: { error: "invalid_grant", error_description: SECRET } }
          : { status: 400, body: { error: SECRET, refresh_token: SECRET } },
      );
      servers.push(idp);
      await assert.rejects(
        refresh({ device_authorization_endpoint: "", token_endpoint: `${idp.url}/known` }, "c", "r"),
        (e: Error) => e.message === "refresh: HTTP 400, invalid_grant",
      );
      await assert.rejects(
        refresh({ device_authorization_endpoint: "", token_endpoint: `${idp.url}/other` }, "c", "r"),
        (e: Error) => e.message === "refresh: HTTP 400, unrecognised error",
      );
    });

    const TRUSTED = "https://cabin.authkit.example/device";
    const DEVICE_CODE = `device-${SECRET}`;
    /** A device endpoint answering `extra` over a well-formed WorkOS reply, and a token endpoint. */
    async function deviceIdp(extra: Record<string, unknown> = {}) {
      let polls = 0;
      const idp = await fake(({ path }) => {
        if (path === "/device") {
          return {
            status: 200,
            body: {
              device_code: DEVICE_CODE,
              user_code: "BCDF-GHJK",
              verification_uri: TRUSTED,
              verification_uri_complete: `${TRUSTED}?user_code=BCDF-GHJK&dc=${SECRET}`,
              interval: 1,
              expires_in: 60,
              extra: SECRET,
              ...extra,
            },
          };
        }
        polls += 1;
        return polls < 2
          ? { status: 400, body: { error: "authorization_pending" } }
          : { status: 200, body: { access_token: "at", refresh_token: "rt" } };
      });
      servers.push(idp);
      return idp;
    }
    const signIn = (
      idp: { url: string },
      lines: string[] = [],
      opts: { verificationUri?: string } = { verificationUri: TRUSTED },
    ) =>
      deviceSignIn({
        endpoints: { device_authorization_endpoint: `${idp.url}/device`, token_endpoint: `${idp.url}/token` },
        clientId: "client",
        verificationUri: opts.verificationUri,
        log: (msg, extra) => lines.push(JSON.stringify({ msg, ...extra })),
        sleep: async () => {},
      });

    it("runs the device flow and prints the environment's URL and the user code, nothing of the provider's", async () => {
      const idp = await deviceIdp();
      const lines: string[] = [];
      const t = await signIn(idp, lines);
      assert.equal(t.access_token, "at");
      assert.deepEqual(
        lines.map((l) => JSON.parse(l)),
        [{ msg: "sign in", open: TRUSTED, user_code: "BCDF-GHJK" }],
      );
      // The secret sits in accepted fields too: the complete URL's query and the device code.
      assert.ok(!lines[0].includes(SECRET));
    });

    it("refuses a verification URL that is not the environment's, without echoing it", async () => {
      const idp = await deviceIdp({ verification_uri: `https://evil.example/${SECRET}` });
      const lines: string[] = [];
      await assert.rejects(
        signIn(idp, lines),
        (e: Error) => /verification URL is not the environment's/.test(e.message) && !e.message.includes(SECRET),
      );
      assert.deepEqual(lines, []);
    });

    it("refuses a user code outside the documented format, or overlapping the device code", async () => {
      for (const user_code of [["BCDF-GHJK"], "bcdf-ghjk", SECRET, "ABCD-EFGH-IJKL", { toString: () => "BCDF-GHJK" }]) {
        const idp = await deviceIdp({ user_code });
        const lines: string[] = [];
        await assert.rejects(
          signIn(idp, lines),
          (e: Error) => /user code is not in the provider's format/.test(e.message) && !e.message.includes(SECRET),
        );
        assert.deepEqual(lines, []);
      }
      const inDeviceCode = await deviceIdp({ device_code: "XXBCDF-GHJKXX", user_code: "BCDF-GHJK" });
      await assert.rejects(signIn(inDeviceCode), /user code is not in the provider's format/);
    });

    it("refuses the device flow before any request when the environment names no verification URL", async () => {
      const idp = await deviceIdp();
      await assert.rejects(signIn(idp, [], {}), /needs LOOKOUT_CHECK_VERIFICATION_URI/);
      assert.deepEqual(idp.calls, []);
    });
  });

  describe("identity and team tokens against the production app", () => {
    let mock: TestServer;
    let lines: string[];
    const log = (msg: string, extra: object = {}) => lines.push(JSON.stringify({ msg, ...extra }));
    beforeEach(async () => {
      mock = await startTestServer();
      lines = [];
    });
    afterEach(async () => {
      await mock.close();
    });

    it("checks /v1/me and team membership", async () => {
      await checkIdentity({ api: mock.url, accessToken: USERS.dev.token, team: "acme", log });
      await assert.rejects(
        checkIdentity({ api: mock.url, accessToken: USERS.dev.token, team: "globex", log }),
        /not a member of team globex/,
      );
      await assert.rejects(
        checkIdentity({ api: mock.url, accessToken: "not-a-token", log }),
        /GET \/v1\/me: expected HTTP 200, got 401/,
      );
    });

    it("runs the lifecycle, proves the refusal reason, and leaves no token live or logged", async () => {
      await checkIdentity({ api: mock.url, accessToken: USERS.dev.token, team: "acme", tokens: true, log });
      assert.deepEqual(
        lines.map((l) => [JSON.parse(l).msg, JSON.parse(l).status]),
        [
          ["GET /v1/me", 200],
          ["team token names", undefined],
          ["issue team token", 201],
          ["GET /v1/me as the team token", 200],
          ["issue a token with the team token", 422],
          ["list tokens with the team token", 422],
          ["revoke team token", 204],
          ["GET /v1/me with the revoked token", 401],
        ],
      );
      assert.deepEqual(await mock.stores.tokens.listTokens("acme"), []);
      const out = lines.join("\n");
      assert.doesNotMatch(out, /lkt_/);
      assert.ok(!out.includes(USERS.dev.token));
      // The user id and team slugs are compared, never printed.
      assert.ok(!out.includes(USERS.dev.id) && !out.includes('"acme"'), out);
      assert.deepEqual(JSON.parse(lines[0]), { msg: "GET /v1/me", status: 200, teams: 1, member: true });
      // No token id, the API's random 32 hex digits, appears anywhere.
      assert.doesNotMatch(out, /[0-9a-f]{32}/);
    });

    it("refuses the token check without a team", async () => {
      await assert.rejects(
        checkIdentity({ api: mock.url, accessToken: USERS.dev.token, tokens: true, log }),
        /needs a team/,
      );
    });
  });

  describe("team-token failure modes", () => {
    let api: Awaited<ReturnType<typeof fake>>;
    const lines: string[] = [];
    const log = (msg: string, extra: object = {}) => lines.push(JSON.stringify({ msg, ...extra }));
    const run = () => checkIdentity({ api: api.url, accessToken: PERSON, team: "acme", tokens: true, log });
    afterEach(async () => {
      await api.close();
      lines.length = 0;
    });

    it("revokes the token after an early failure", async () => {
      api = await tokenApi({ "GET /v1/me|token": () => ({ status: 500, body: { leak: SECRET } }) });
      await assert.rejects(
        run(),
        (e: Error) => e.message === "GET /v1/me as the team token: expected HTTP 200, got 500",
      );
      assert.ok(api.calls.includes(`DELETE /v1/teams/acme/tokens/${ID1}`));
      assert.ok(!lines.join("").includes(SECRET));
    });

    it("revokes both tokens when the team token can mint, and fails", async () => {
      api = await tokenApi({
        "POST /v1/teams/acme/tokens|token": () => ({ status: 201, body: { id: ID2, token: tokenValue(ID2) } }),
      });
      await assert.rejects(run(), /must not mint tokens/);
      assert.ok(api.calls.includes(`DELETE /v1/teams/acme/tokens/${ID1}`));
      assert.ok(api.calls.includes(`DELETE /v1/teams/acme/tokens/${ID2}`));
    });

    it("says a minted token with no usable id cannot be revoked, and still revokes the issued one", async () => {
      for (const body of [{ token: tokenValue(ID2) }, { id: [ID2], token: tokenValue(ID2) }, { id: "nothex" }]) {
        api = await tokenApi({ "POST /v1/teams/acme/tokens|token": () => ({ status: 201, body }) });
        await assert.rejects(run(), (e: Error) =>
          new RegExp(
            `^issue a token with the team token: it was issued; team tokens must not mint tokens; the minted token has no usable id, so token ${RUN}-mint on team acme cannot be revoked by this run; ${esc(BY_HAND)}$`,
          ).test(e.message),
        );
        assert.ok(api.calls.includes(`DELETE /v1/teams/acme/tokens/${ID1}`));
        assert.ok(!api.calls.includes(`DELETE /v1/teams/acme/tokens/${ID2}`));
        await api.close();
      }
      api = await tokenApi();
    });

    it("requires a primitive string id on the issued token", async () => {
      api = await tokenApi({
        "POST /v1/teams/acme/tokens|person": () => ({ status: 201, body: { id: [ID1], token: tokenValue(ID1) } }),
      });
      await assert.rejects(
        run(),
        (e: Error) =>
          new RegExp(`no usable id, so token ${RUN} on team acme cannot be revoked by this run; ${esc(BY_HAND)}$`).test(
            e.message,
          ) && !e.message.includes(ID1),
      );
      assert.ok(!api.calls.some((c) => c.startsWith("DELETE")));
    });

    it("asks for the one-day expiry on both issue requests", async () => {
      api = await tokenApi();
      await run();
      const posts = api.calls.flatMap((c, i) => (c === "POST /v1/teams/acme/tokens" ? [api.bodies[i]] : []));
      assert.equal(posts.length, 2);
      for (const b of posts) assert.equal(JSON.parse(b).expires_in_days, 1);
    });

    it("names each probe token locally, uniquely per run, and prints that name", async () => {
      const names: string[] = [];
      for (let i = 0; i < 2; i++) {
        api = await tokenApi();
        await run();
        const posted = api.calls.flatMap((c, j) =>
          c === "POST /v1/teams/acme/tokens" ? [JSON.parse(api.bodies[j]).name] : [],
        );
        assert.match(posted[0], new RegExp(`^${RUN}$`));
        assert.equal(posted[1], `${posted[0]}-mint`);
        assert.deepEqual(JSON.parse(lines[1]), { msg: "team token names", issued: posted[0], minted: posted[1] });
        names.push(posted[0]);
        await api.close();
        lines.length = 0;
      }
      assert.notEqual(names[0], names[1]);
      api = await tokenApi();
    });

    it("never prints a remote token id, even from responses it cannot validate", async () => {
      // An issued token whose value is unusable (its id is never checked against a secret),
      // and a minted child whose token the check never sees: both ids reach cleanup, which fails.
      api = await tokenApi({
        "POST /v1/teams/acme/tokens|person": () => ({ status: 201, body: { id: ID1, token: `lkt_${ID2}` } }),
        [`DELETE /v1/teams/acme/tokens/${ID1}|person`]: () => ({ status: 503 }),
      });
      await assert.rejects(run(), (e: Error) =>
        new RegExp(
          `^issue team token: the response is not a usable token; cleanup on team acme: could not revoke the issued token ${RUN} \\(HTTP 503\\); ${esc(BY_HAND)}$`,
        ).test(e.message),
      );
      assert.ok(api.calls.includes(`DELETE /v1/teams/acme/tokens/${ID1}`));
      assert.doesNotMatch(lines.join(""), /[0-9a-f]{32}/);
      await api.close();
      lines.length = 0;

      api = await tokenApi({
        "POST /v1/teams/acme/tokens|token": () => ({ status: 201, body: { id: ID2, token: tokenValue(ID2) } }),
        [`DELETE /v1/teams/acme/tokens/${ID2}|person`]: () => ({ status: 503 }),
      });
      let message = "";
      await assert.rejects(run(), (e: Error) => ((message = e.message), true));
      assert.match(
        message,
        new RegExp(
          `cleanup on team acme: could not revoke the token the team token minted, ${RUN}-mint \\(HTTP 503\\); ${esc(BY_HAND)}$`,
        ),
      );
      assert.ok(api.calls.includes(`DELETE /v1/teams/acme/tokens/${ID1}`));
      assert.ok(api.calls.includes(`DELETE /v1/teams/acme/tokens/${ID2}`));
      assert.doesNotMatch(message + lines.join(""), /[0-9a-f]{32}/);
    });

    it("does not take another 422 for the team-token refusal", async () => {
      for (const body of [
        { error: { code: "validation_failed", message: "body is not valid JSON" } },
        { error: { code: "unsupported_network", message: TEAM_TOKEN_REFUSAL } },
        undefined,
      ]) {
        api = await tokenApi({ "POST /v1/teams/acme/tokens|token": () => ({ status: 422, body }) });
        await assert.rejects(run(), /issue a token with the team token: HTTP 422 without the team-token refusal/);
        await api.close();
      }
      api = await tokenApi({
        "GET /v1/teams/acme/tokens|token": () => ({
          status: 422,
          body: { error: { code: "validation_failed", message: "x" } },
        }),
      });
      await assert.rejects(run(), /list tokens with the team token: HTTP 422 without the team-token refusal/);
    });

    it("requires the team token's teams to be exactly the team", async () => {
      api = await tokenApi({
        "GET /v1/me|token": () => ({
          status: 200,
          body: { user: { id: `token:${ID1}` }, teams: [{ slug: "acme" }, { slug: "globex" }] },
        }),
      });
      await assert.rejects(run(), /its teams are not exactly acme/);
    });

    it("keeps the original failure and reports a failed cleanup", async () => {
      api = await tokenApi({
        "GET /v1/me|token": () => ({ status: 500 }),
        [`DELETE /v1/teams/acme/tokens/${ID1}|person`]: () => ({ status: 503 }),
      });
      await assert.rejects(run(), (e: Error) =>
        new RegExp(
          `^GET /v1/me as the team token: expected HTTP 200, got 500; cleanup on team acme: could not revoke the issued token ${RUN} \\(HTTP 503\\); ${esc(BY_HAND)}$`,
        ).test(e.message),
      );
    });

    it("never prints response content in logs or errors, even in fields it accepts", async () => {
      // A user id and a slug of valid shape that carry the secret.
      api = await tokenApi({
        "GET /v1/me|person": () => ({
          status: 200,
          body: { user: { id: `user_${SECRET}` }, teams: [{ slug: SECRET }, { slug: "acme" }] },
        }),
        "POST /v1/teams/acme/tokens|person": () => ({ status: 201, body: { id: "not-hex", token: SECRET } }),
      });
      await assert.rejects(run(), (e: Error) => /no usable id/.test(e.message) && !e.message.includes(SECRET));
      assert.ok(lines.length > 0);
      assert.ok(!lines.join("").toLowerCase().includes(SECRET.toLowerCase()));
    });

    it("prints nothing of a team token's identity or teams", async () => {
      api = await tokenApi();
      await run();
      const line = lines.map((l) => JSON.parse(l)).find((l) => l.msg === "GET /v1/me as the team token");
      assert.deepEqual(line, { msg: "GET /v1/me as the team token", status: 200 });
      assert.ok(!lines.join("").includes("token:"));
    });

    it("revokes an issued token whose value is unusable, by its id", async () => {
      api = await tokenApi({
        "POST /v1/teams/acme/tokens|person": () => ({ status: 201, body: { id: ID1, token: SECRET } }),
      });
      await assert.rejects(run(), (e: Error) => /not a usable token/.test(e.message) && !e.message.includes(SECRET));
      assert.ok(api.calls.includes(`DELETE /v1/teams/acme/tokens/${ID1}`));
    });
  });

  describe("the CLI", function () {
    this.timeout(30_000);
    const REFRESH = `refresh-${SECRET}`;
    const STATIC = randomBytes(24).toString("hex");
    let idp: Awaited<ReturnType<typeof fake>>;
    let app: { url: string; close(): Promise<void> };
    let envFile: string;
    let idpReply: () => Reply;

    before(async () => {
      idp = await fake(({ path, body }) => {
        if (path !== "/token") return undefined;
        return new URLSearchParams(body).get("refresh_token") === REFRESH
          ? idpReply()
          : { status: 400, body: { error: "invalid_grant" } };
      });
      let handler: Handler = async () => ({ status: 503, headers: {}, body: "" });
      const listening = await listen(
        createHttpServer((req) => handler(req)),
        0,
      );
      const env = {
        LOOKOUT_OAUTH_DEVICE_AUTHORIZATION_ENDPOINT: `${idp.url}/device`,
        LOOKOUT_OAUTH_TOKEN_ENDPOINT: `${idp.url}/token`,
      };
      handler = buildApp(
        loadConfig(
          {
            ...env,
            LOOKOUT_STORE: "memory",
            LOOKOUT_TOKEN: STATIC,
            LOOKOUT_TOKEN_USER_ID: "user_cli",
            LOOKOUT_TOKEN_EMAIL: "cli@example.com",
            LOOKOUT_OAUTH_ISSUER: listening.url,
            LOOKOUT_SECRET_KEY: randomBytes(32).toString("base64"),
          },
          { allowLoopbackIssuer: true },
        ),
      );
      app = listening;
      envFile = join(mkdtempSync(join(tmpdir(), "workos-check-")), "test.env");
      writeFileSync(
        envFile,
        `LOOKOUT_JWT_CLIENT_ID=client_test\n${Object.entries(env)
          .map(([k, v]) => `${k}=${v}`)
          .join("\n")}\n`,
      );
    });
    after(async () => {
      await app.close();
      await idp.close();
    });

    const cli = (args: string[]) =>
      new Promise<{ code: number; out: string }>((ok) => {
        execFile(
          process.execPath,
          ["--import", "tsx", "scripts/workos-device-check.ts", "--env", envFile, ...args],
          { env: { ...process.env, LOOKOUT_CHECK_REFRESH_TOKEN: REFRESH } },
          (err, stdout, stderr) =>
            ok({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, out: stdout + stderr }),
        );
      });

    it("checks a deployed API whose issuer is its own URL", async () => {
      idpReply = () => ({ status: 200, body: { access_token: STATIC, refresh_token: `next-${SECRET}` } });
      const r = await cli(["--api", app.url]);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /"msg":"ok"/);
      // The signed-in user is in no team, so the one team is their personal team.
      assert.match(r.out, /"msg":"GET \/v1\/me","status":200,"teams":1/);
      assert.ok(!r.out.includes("user_cli") && !r.out.includes(SECRET) && !r.out.includes(STATIC));
    });

    it("prints a fixed reason when the provider refuses, never its text", async () => {
      idpReply = () => ({ status: 400, body: { error: REFRESH, error_description: REFRESH } });
      const r = await cli(["--api", app.url]);
      assert.equal(r.code, 1);
      assert.match(r.out, /"msg":"check failed","reason":"refresh: HTTP 400, unrecognised error"/);
      assert.ok(!r.out.includes(SECRET));
    });

    it("treats an empty --api as invalid, not as in-process", async () => {
      const r = await cli(["--api", ""]);
      assert.equal(r.code, 1);
      assert.match(r.out, /"reason":"--api must be an absolute URL"/);
      assert.doesNotMatch(r.out, /in-process/);
    });
  });
});
