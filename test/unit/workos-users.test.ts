// The WorkOS client DELETE /v1/me deletes sign-in identities with, and how the configuration wires it, against a local
// HTTP server in place of WorkOS.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { userPrincipal } from "../../src/auth/verifier.js";
import { WorkosHttpDirectory, workosApiKey } from "../../src/auth/workos-users.js";
import { buildApp, directoryFor, loadConfig } from "../../src/config.js";
import { personalSlug, personalTeam } from "../../src/domain/personal.js";
import { MemoryStores } from "../../src/store/memory.js";

const KEY = "sk_test_fake_workos_key";
const USER = "user_01ABC";

describe("the WorkOS user directory", () => {
  let server: Server;
  let url: string;
  let seen: { method?: string; url?: string; authorization?: string }[];
  let answer: { status: number; headers?: Record<string, string>; body?: string };
  beforeEach(async () => {
    seen = [];
    answer = { status: 200, body: "{}" };
    server = createServer((req, res) => {
      seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
      res.writeHead(answer.status, answer.headers).end(answer.body);
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(() => {
    server.closeAllConnections();
    server.close();
  });
  const directory = (key = KEY) => new WorkosHttpDirectory({ apiKey: async () => key, baseUrl: url });

  it("asks for and deletes exactly one user, with the key as the bearer", async () => {
    assert.equal(await directory().hasUser(USER), true);
    answer = { status: 204 };
    await directory().deleteUser(USER);
    const authorization = `Bearer ${KEY}`;
    assert.deepEqual(seen, [
      { method: "GET", url: `/user_management/users/${USER}`, authorization },
      { method: "DELETE", url: `/user_management/users/${USER}`, authorization },
    ]);
  });

  it("reads a 404 as no such user, and as deleted", async () => {
    answer = { status: 404, body: '{"message":"not found"}' };
    assert.equal(await directory().hasUser(USER), false);
    await directory().deleteUser(USER);
  });

  for (const status of [302, 400, 401, 403, 422, 429, 500, 503]) {
    it(`throws on ${status} from either call, naming no key and nothing WorkOS said`, async () => {
      answer = { status, headers: { location: `${url}/elsewhere` }, body: '{"message":"about your key"}' };
      for (const call of [() => directory().hasUser(USER), () => directory().deleteUser(USER)]) {
        await assert.rejects(call, (e: Error) => !/sk_test|about your key/.test(e.message + String(e.cause)));
      }
      assert.ok(seen.every((r) => r.url !== "/elsewhere"));
    });
  }

  it("sends nothing for an id that is not a WorkOS user's", async () => {
    for (const id of ["user_1/../../organizations/org_1", "user_", "org_1", ""]) {
      await assert.rejects(directory().hasUser(id));
      await assert.rejects(directory().deleteUser(id));
    }
    assert.deepEqual(seen, []);
  });

  it("trims the key, and refuses one no header can carry without repeating it", async () => {
    assert.equal(await directory(`  ${KEY}\r\n`).hasUser(USER), true);
    assert.equal(seen[0].authorization, `Bearer ${KEY}`);
    for (const bad of ["", " \n", "sk_test_a\nkey", "sk_test_a key", "sk_test_a\u2028key", "sk_test_\u00e9"]) {
      const calls = [
        () => directory(bad).hasUser(USER),
        () => directory(bad).deleteUser(USER),
        workosApiKey(async () => bad),
      ];
      for (const call of calls) {
        await assert.rejects(call, (e: Error) => /WorkOS API key/.test(e.message) && !/sk_/.test(e.message));
      }
    }
    assert.equal(seen.length, 1);
  });

  describe("as configured", () => {
    const env = () => ({
      LOOKOUT_STORE: "memory",
      LOOKOUT_TOKEN: "x".repeat(40),
      LOOKOUT_TOKEN_USER_ID: USER,
      LOOKOUT_TOKEN_EMAIL: "u@example.com",
      LOOKOUT_OAUTH_ISSUER: "https://api.lookout.test",
      LOOKOUT_OAUTH_DEVICE_AUTHORIZATION_ENDPOINT: "https://auth.test/device",
      LOOKOUT_OAUTH_TOKEN_ENDPOINT: "https://auth.test/token",
      LOOKOUT_SECRET_KEY: Buffer.alloc(32).toString("base64"),
      LOOKOUT_WORKOS_API_URL: `${url}/`,
    });

    it("has no directory without a key", () => {
      assert.equal(directoryFor(loadConfig(env())), null);
    });

    it("reads the named parameter for every call, so a replaced key is used at once", async () => {
      const names: string[] = [];
      const keys = ["sk_test_first\n", "sk_test_second"];
      const name = "/lookout-test/api/workos-api-key";
      const d = directoryFor(loadConfig({ ...env(), LOOKOUT_WORKOS_API_KEY_PARAMETER: name }), async (n) => {
        names.push(n);
        return keys.shift()!;
      })!;
      assert.deepEqual(names, []);
      await d.hasUser(USER);
      await d.deleteUser(USER);
      assert.deepEqual(names, [name, name]);
      assert.deepEqual(
        seen.map((r) => r.authorization),
        ["Bearer sk_test_first", "Bearer sk_test_second"],
      );
    });

    it("calls api.workos.com unless told otherwise", () => {
      const config = loadConfig({ ...env(), LOOKOUT_WORKOS_API_URL: undefined, LOOKOUT_WORKOS_API_KEY: KEY });
      const d = directoryFor(config) as unknown as { opts: { baseUrl: string } };
      assert.equal(d.opts.baseUrl, "https://api.workos.com");
    });

    it("reaches WorkOS from DELETE /v1/me of the app built from the configuration", async () => {
      const config = loadConfig({ ...env(), LOOKOUT_WORKOS_API_KEY: KEY });
      const stores = new MemoryStores();
      const app = buildApp(config, stores);
      const slug = personalSlug(USER);
      assert.equal(await stores.teams.createPersonalTeam(personalTeam(USER), userPrincipal(USER)), "created");
      const send = () =>
        app({
          method: "DELETE",
          path: "/v1/me",
          query: new URLSearchParams(),
          headers: { authorization: `Bearer ${"x".repeat(40)}`, "content-type": "application/json" },
          body: JSON.stringify({ confirm: slug }),
        });
      answer = { status: 401 };
      assert.equal((await send()).status, 503);
      assert.ok(!stores.teams.deleted.has(slug));
      answer = { status: 200, body: "{}" };
      assert.equal((await send()).status, 204);
      assert.ok(stores.teams.deleted.has(slug));
      assert.deepEqual(
        seen.map((r) => r.method),
        ["GET", "GET", "DELETE"],
      );
    });
  });
});
