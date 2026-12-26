// The public reads (src/public.ts) on the app as deployed: buildApp puts CORS, OPTIONS and HEAD in front of it.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ApiRequest, ApiResponse } from "../../src/app.js";
import { buildApp, loadConfig, MIN_STATIC_TOKEN_LENGTH } from "../../src/config.js";
import { assertMatchesContract, documentedOperations, spec } from "../../src/contract/openapi.js";
import { PERSONAL_PLAN, PLANS, UNCLAIMED_PLAN } from "../../src/domain/plans.js";
import { CLAIM_MS } from "../../src/domain/unclaimed.js";
import { createHttpServer, listen } from "../../src/http.js";
import { silentLogger } from "../../src/log.js";
import { CORS_HEADERS, noRouteHeaders, priceText, publicReads, withPublicReads } from "../../src/public.js";
import { MemoryStores } from "../../src/store/memory.js";

const TOKEN = "t".repeat(MIN_STATIC_TOKEN_LENGTH);
const URL_ = "https://api.example";
const base = {
  LOOKOUT_STORE: "memory",
  LOOKOUT_TOKEN: TOKEN,
  LOOKOUT_TOKEN_USER_ID: "ci",
  LOOKOUT_TOKEN_EMAIL: "ci@example.com",
  LOOKOUT_OAUTH_ISSUER: `${URL_}/`,
  LOOKOUT_OAUTH_DEVICE_AUTHORIZATION_ENDPOINT: "https://auth.example/device",
  LOOKOUT_OAUTH_TOKEN_ENDPOINT: "https://auth.example/token",
  LOOKOUT_SECRET_KEY: randomBytes(32).toString("base64"),
};
const hosted = {
  ...base,
  LOOKOUT_MCP_AUTHKIT_DOMAIN: "https://lookout.authkit.example",
  LOOKOUT_WORKOS_CLIENT_ID: "client_01ABC",
  LOOKOUT_MAX_UNCLAIMED_TEAMS: "40",
  LOOKOUT_STRIPE_WEBHOOK_SECRET: "whsec_test",
  LOOKOUT_STRIPE_API_KEY: "rk_test_unused",
  // Nothing listens here. A failed price lookup is caught, so the test that no public read calls Stripe counts requests.
  LOOKOUT_STRIPE_API_URL: "http://127.0.0.1:9",
  LOOKOUT_BILLING_RETURN_URL: `${URL_}/billing/return`,
};

/** Fails on any use, so a public read cannot touch team data unnoticed. */
const noStores = new Proxy({} as MemoryStores, {
  get: (_t, name) =>
    new Proxy(
      {},
      {
        get: (_s, method) => () => {
          throw new Error(`a public read used stores.${String(name)}.${String(method)}`);
        },
      },
    ),
});

type App = (req: ApiRequest) => Promise<ApiResponse>;
const app = (env: Record<string, string>, stores: MemoryStores = new MemoryStores()): App =>
  buildApp(loadConfig(env), stores);
const send = (a: App, method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
  a({ method, path, query: new URLSearchParams(), headers, body });
const read = async (a: App, path: string) => {
  const res = await send(a, "GET", path);
  assert.equal(res.status, 200, path);
  return JSON.parse(String(res.body));
};
const corsOf = (res: ApiResponse) => Object.keys(res.headers).filter((h) => /^access-control-/i.test(h));
const BROWSER = { origin: "https://agent.example" };

describe("public reads", () => {
  describe("the index", () => {
    it("links everything the hosted service offers, on its own address, and every GET link answers", async () => {
      const a = app(hosted);
      const { links } = await read(a, "/");
      assert.deepEqual(Object.keys(links), [
        "docs",
        "llms",
        "auth",
        "openapi",
        "plans",
        "upgrade",
        "authorization",
        "signup",
        "mcp",
        "mcp_authorization",
        "connect",
        "source",
      ]);
      const own = Object.entries<{ url: string }>(links).filter(([name]) => name !== "source");
      for (const [name, { url }] of own) assert.ok(url.startsWith(`${URL_}/`) && !url.startsWith(`${URL_}//`), name);
      for (const [name, { url }] of own.filter(([n]) => !["upgrade", "signup", "mcp"].includes(n))) {
        assert.equal((await send(a, "GET", url.slice(URL_.length))).status, name === "auth" ? 301 : 200, name);
      }
    });

    it("leaves out what a self-hosted copy does not serve", async () => {
      const { links } = await read(app(base), "/");
      assert.deepEqual(Object.keys(links), ["openapi", "plans", "authorization", "source"]);
    });

    it("lists the operations of the served OpenAPI document in its order and nothing else, so not the webhook", async () => {
      const methods = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];
      for (const env of [hosted, base]) {
        const a = app(env);
        const { routes } = await read(a, "/");
        const { paths } = await read(a, "/openapi.json");
        const operations = Object.entries<any>(paths).flatMap(([path, item]) =>
          Object.keys(item)
            .filter((key) => methods.includes(key))
            .map((method) => ({ method: method.toUpperCase(), path, summary: item[method].summary })),
        );
        assert.deepEqual(routes, operations);
        assert.ok(routes.length > 30, String(routes.length));
        assert.ok(routes.some((r: any) => r.method === "POST" && r.path === "/v1/signup"));
        assert.ok(!JSON.stringify(routes).includes("webhook"));
      }
    });
  });

  describe("the OpenAPI document", () => {
    it("is the contract the responses are checked against, with this deployment's address", async () => {
      const { servers, ...rest } = await read(app(base), "/openapi.json");
      assert.deepEqual(servers, [{ url: URL_ }]);
      const { "/webhooks/stripe": webhook, ...callable } = spec.paths;
      assert.ok(webhook, "the contract has the webhook, which only Stripe calls");
      assert.deepEqual(rest, { ...spec, paths: callable });
    });

    it("gives every operation a name and a summary, which tool generators use", () => {
      const ops = documentedOperations().map((op) => spec.paths[op.path][op.method.toLowerCase()]);
      for (const op of ops) assert.match(op.operationId ?? "", /^[a-z][A-Za-z]+$/, op.summary ?? op.description);
      for (const op of ops) assert.ok(op.summary?.length > 5, op.operationId);
      assert.equal(new Set(ops.map((op) => op.operationId)).size, ops.length, "an operationId is used twice");
    });

    it("has no key without a value, which an unquoted comma in a YAML description leaves behind", () => {
      const empty = (node: any, path: string): string[] =>
        node === null
          ? [path]
          : typeof node === "object"
            ? Object.entries(node).flatMap(([key, value]) => empty(value, `${path}/${key}`))
            : [];
      assert.deepEqual(empty(spec, ""), []);
    });

    it("names no internal route, account, host or repository", async () => {
      const text = String((await send(app(hosted), "GET", "/openapi.json")).body);
      for (const secret of [
        /\/internal\//,
        /arn:aws/,
        /amazonaws/,
        /\b\d{12}\b/,
        /github\.com/,
        /staging/i,
        /LOOKOUT_/,
        /(price|cus|sub|whsec|rk|sk)_[A-Za-z0-9]{8,}/,
        /client_01/,
      ]) {
        assert.ok(!secret.test(text), String(secret));
      }
    });
  });

  describe("the plans", () => {
    it("states the limits that are enforced, the prices, the chain and how to upgrade", async () => {
      const body = await read(app(hosted), "/plans");
      assert.deepEqual(body.networks, ["ethereum_mainnet"]);
      assert.deepEqual(
        body.plans.map((p: any) => [p.plan, p.name, p.limits.monitors, p.price.amount, p.price.display]),
        [
          ["unclaimed", "Unclaimed", UNCLAIMED_PLAN.limit, 0, "free"],
          ["personal", "Free", PERSONAL_PLAN.limit, 0, "free"],
          ["pro", "Pro", 100, 9900, "99.00 USD per month"],
        ],
      );
      assert.equal(body.upgrade.available, true);
      assert.deepEqual(body.upgrade.plans, ["pro"]);
      assert.equal(body.upgrade.url, `${URL_}/v1/teams/{team}/upgrade`);
      assert.ok(spec.paths[body.upgrade.url.slice(URL_.length)].post, "the upgrade route is in the contract");
      assert.ok(!JSON.stringify(body).includes("lookup"), "a Stripe lookup key is shown");
    });

    it("has a person agree to the price and pay, and tells an agent when to stop and what to do next", async () => {
      const { steps } = (await read(app(hosted), "/plans")).upgrade as { steps: string[] };
      const step = (text: string) => steps.findIndex((s) => s.includes(text));
      const order = [
        "Get a token",
        "go on only if they agree",
        "POST the plan",
        "They pay on Stripe's page",
        "GET the",
      ];
      assert.deepEqual(order.map(step), [0, 1, 2, 3, 4]);
      assert.match(steps[3], /an agent cannot pay/);

      // Every state of the contract is either polled on or explained, so no checkout leaves an agent waiting.
      const polling = ["reserving", "pending", "processing"];
      for (const state of polling) assert.ok(steps[4].includes(state), state);
      assert.match(steps[4], /Stop at any other state and tell the person what it means/);
      // Only Stripe's webhook ends processing, so polling on it needs a limit of its own.
      assert.match(steps[5], /^processing for more than 5 minutes: .*Stop, tell the person, and do not start another/);
      const final = steps.slice(6);
      const explained = final.flatMap((s) => s.slice(0, s.indexOf(":")).split(" or "));
      assert.deepEqual([...polling, ...explained].sort(), [...spec.components.schemas.UpgradeState.enum].sort());
      const after = (state: string) => final.find((s) => s.slice(0, s.indexOf(":")).includes(state))!;
      for (const state of ["expired", "abandoned", "failed"]) assert.match(after(state), /only if the person still/);
      assert.match(after("duplicate"), /may still be under way. Do not start another/);
    });

    it("states no price for a plan a deployment without billing cannot sell, and no sign-up plan without sign-up", async () => {
      const body = await read(app(base), "/plans");
      assert.deepEqual(
        body.plans.map((p: any) => [p.plan, p.limits.monitors, p.price?.amount ?? null]),
        [
          ["personal", 10, 0],
          ["pro", 100, null],
        ],
      );
      assert.deepEqual(body.upgrade, { available: false, reason: "This deployment does not sell plans." });
    });

    it("keeps the price and offers no upgrade while new checkouts are paused", async () => {
      const a = app({ ...hosted, LOOKOUT_CHECKOUT_PAUSED: "true" });
      const body = await read(a, "/plans");
      assert.equal(body.plans[2].price.amount, 9900);
      assert.deepEqual(body.upgrade, { available: false, reason: "New upgrades are paused on this deployment." });
      assert.ok(!("upgrade" in (await read(a, "/")).links));
    });

    it("writes a price as a person reads it, whatever its period or currency", () => {
      const price = { amount: 9900, currency: "usd", interval: "month", interval_count: 1 } as const;
      assert.equal(priceText(price), "99.00 USD per month");
      assert.equal(priceText({ ...price, interval_count: 3 }), "99.00 USD every 3 months");
      assert.equal(priceText({ ...price, currency: "jpy", interval: "year" }), "9900 JPY per year");
      assert.equal(priceText({ ...price, amount: 0 }), "free");
    });

    it("names the time a person really has to claim an account", () => {
      assert.ok(UNCLAIMED_PLAN.description.includes(`within ${CLAIM_MS / 86_400_000} days`));
    });

    it("states the price, currency and period that infra/account creates in Stripe, for every paid plan", () => {
      const tf = readFileSync("infra/account/variables.tf", "utf8");
      const plans = /variable "stripe_plans" \{[\s\S]*?\n {2}default = \{\n([\s\S]*?)\n {2}\}\n/.exec(tf)?.[1] ?? "";
      const created = [...plans.matchAll(/^ {4}(\w+) = \{\n([\s\S]*?)^ {4}\}/gm)].map(([, id, body]) => {
        const field = (name: string) => new RegExp(`^ *${name} += "?([^"\\n]+)"?$`, "m").exec(body)?.[1];
        return [id, field("lookup_key"), Number(field("unit_amount")), field("currency"), field("interval"), 1];
      });
      const stated = PLANS.filter((p) => p.lookupKey !== null).map(({ id, lookupKey, price }) => [
        id,
        lookupKey,
        price.amount,
        price.currency,
        price.interval,
        price.interval_count,
      ]);
      assert.deepEqual(created, stated);
    });
  });

  describe("for browsers and caches", () => {
    it("calls no Stripe", async () => {
      let calls = 0;
      const stripe = await listen(
        createHttpServer(async () => {
          calls++;
          return { status: 200, headers: {}, body: '{"data":[]}' };
        }),
      );
      try {
        const a = app({ ...hosted, LOOKOUT_STRIPE_API_URL: stripe.url });
        for (const path of publicReads(true)) assert.equal((await send(a, "GET", path)).status, 200, path);
        // Another app, so its lookup shares no cache with `a`. It is the only one, and a late call from `a` is in by now.
        const other = app({ ...hosted, LOOKOUT_STRIPE_API_URL: stripe.url });
        await send(other, "GET", "/v1/plans", { authorization: `Bearer ${TOKEN}` });
        assert.equal(calls, 1);
      } finally {
        await stripe.close();
      }
    });

    it("reads no store, and can be cached by anyone", async () => {
      const a = app(hosted, noStores);
      for (const path of ["/", "/openapi.json", "/plans"]) {
        const res = await send(a, "GET", path);
        assert.equal(res.status, 200, path);
        assert.equal(res.headers["cache-control"], "public, max-age=300", path);
        assertMatchesContract("GET", path, 200, JSON.parse(String(res.body)));
      }
    });

    it("answers the same with or without a token, a cookie or an origin", async () => {
      const a = app(hosted);
      for (const path of publicReads(true)) {
        const plain = await send(a, "GET", path);
        const dressed = await send(a, "GET", path, { ...BROWSER, authorization: `Bearer ${TOKEN}`, cookie: "a=b" });
        assert.deepEqual(dressed, plain, path);
      }
    });

    it("lets any site read each public path without credentials", async () => {
      const a = app(hosted);
      for (const path of publicReads(true)) {
        const res = await send(a, "GET", path, BROWSER);
        assert.equal(res.status, 200, path);
        assert.deepEqual(corsOf(res), ["access-control-allow-origin"], path);
        assert.equal(res.headers["access-control-allow-origin"], "*", path);

        const preflight = await send(a, "OPTIONS", path, { ...BROWSER, "access-control-request-method": "GET" });
        assert.equal(preflight.status, 204, path);
        assert.equal(preflight.body, undefined, path);
        assert.equal(preflight.headers["access-control-allow-origin"], "*", path);
        assert.equal(preflight.headers["access-control-allow-methods"], "GET, HEAD", path);
        // `*` leaves Authorization out; naming it would let a page send a bearer.
        assert.equal(preflight.headers["access-control-allow-headers"], "*", path);
        assert.ok(!("access-control-allow-credentials" in preflight.headers), path);
      }
    });

    it("lets a page read an error too, so it sees the reason and not a network failure", async () => {
      const failing = async () => ({ status: 500, headers: { "content-type": "application/json" }, body: "{}" });
      const res = await send(withPublicReads(failing, true, silentLogger), "GET", "/plans", BROWSER);
      assert.deepEqual(res, { ...(await failing()), headers: { ...(await failing()).headers, ...CORS_HEADERS } });
    });

    it("answers HEAD over HTTP as GET without the body", async () => {
      const srv = await listen(createHttpServer(app(hosted)));
      try {
        for (const path of publicReads(true)) {
          const get = await fetch(srv.url + path);
          const head = await fetch(srv.url + path, { method: "HEAD" });
          assert.equal(head.status, 200, path);
          for (const h of ["content-type", "cache-control", "access-control-allow-origin"]) {
            assert.equal(head.headers.get(h), get.headers.get(h), `${path} ${h}`);
          }
          assert.equal(await head.text(), "", path);
        }
      } finally {
        await srv.close();
      }
    });

    it("does not answer an address that only resembles a public one", async () => {
      assert.equal((await send(app(hosted), "GET", "/openapiXjson")).status, 404);
      // The Node server used to read `//x` as a host, which left the path after it.
      const srv = await listen(createHttpServer(app(hosted)));
      try {
        for (const path of ["//plans", "//other.example/plans"]) {
          const res = await fetch(srv.url + path);
          assert.equal(res.status, 404, path);
          assert.equal(res.headers.get("access-control-allow-origin"), null, path);
        }
      } finally {
        await srv.close();
      }
    });

    it("lets a page read the 404 of a page that does not exist, and changes nothing else in it", async () => {
      for (const env of [hosted, base]) {
        for (const path of ["/nowhere", "/v1", "/webhooks", "/billing", "/openapi.yaml", "/%2Fmcp"]) {
          const res = await send(app(env), "GET", path, BROWSER);
          assert.deepEqual(res, {
            status: 404,
            headers: { "access-control-allow-origin": "*", "content-type": "application/json" },
            body: JSON.stringify({ error: { code: "not_found", message: `no route GET ${path}` } }),
          });
        }
      }
    });

    it("gives that header to no request with credentials, and to no other method", async () => {
      const a = app(hosted);
      for (const [name, value] of [
        ["authorization", `Bearer ${TOKEN}`],
        ["authorization", "Bearer wrong"],
        ["authorization", ""],
        ["cookie", "a=b"],
      ]) {
        const res = await send(a, "GET", "/nowhere", { ...BROWSER, [name]: value });
        assert.equal(res.status, 404);
        assert.deepEqual(corsOf(res), [], `${name}: ${value}`);
      }
      for (const method of ["HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE", "get"]) {
        for (const path of ["/nowhere", "/mcp", "/connect", "/start.md"]) {
          if (path === "/start.md" && ["HEAD", "OPTIONS", "get"].includes(method)) continue;
          assert.deepEqual(corsOf(await send(a, method, path, BROWSER)), [], `${method} ${path}`);
        }
      }
    });

    it("gives a route that exists for another method no header", () => {
      const req = { method: "GET", path: "/x", query: new URLSearchParams(), headers: {}, body: undefined };
      assert.deepEqual(noRouteHeaders(req, false), CORS_HEADERS);
      assert.deepEqual(noRouteHeaders(req, true), {});
    });

    it("covers only the pages the deployment serves", async () => {
      const a = app(base);
      for (const path of publicReads(true).filter((p) => !publicReads(false).includes(p))) {
        assert.equal((await send(a, "OPTIONS", path)).status, 404, path);
        // Without MCP these are pages that do not exist, like any other.
        assert.equal((await send(a, "GET", path)).status, 404, path);
      }
    });
  });

  describe("everything else", () => {
    const fill = (path: string) => path.replace("{team}", "acme").replace(/\{\w+\}/g, "x");
    const isPublic = (path: string) => publicReads(true).includes(path);

    it("still refuses every authenticated route without a token, with no CORS header and no preflight", async () => {
      const a = app(hosted);
      const authed = documentedOperations().filter(
        (op) => spec.paths[op.path][op.method.toLowerCase()].security === undefined,
      );
      assert.ok(authed.length > 20 && authed.some((op) => op.path === "/v1/plans"));
      for (const { method, path } of authed) {
        const name = `${method} ${path}`;
        const res = await send(a, method, fill(path), BROWSER);
        assert.equal(res.status, 401, name);
        assert.deepEqual(corsOf(res), [], name);
        const preflight = await send(a, "OPTIONS", fill(path), BROWSER);
        assert.equal(preflight.status, 404, name);
        assert.deepEqual(corsOf(preflight), [], name);
      }
    });

    it("gives an authenticated answer no CORS header either", async () => {
      const res = await send(app(hosted), "GET", "/v1/plans", { ...BROWSER, authorization: `Bearer ${TOKEN}` });
      assert.equal(res.status, 200);
      assert.deepEqual(corsOf(res), []);
      assert.match(res.headers["cache-control"], /^private/);
    });

    it("gives sign-up, sign-in, MCP, billing and webhook paths no CORS header", async () => {
      const a = app(hosted);
      for (const [method, path] of [
        ["POST", "/v1/signup"],
        ["GET", "/mcp"],
        ["POST", "/mcp"],
        ["GET", "/connect"],
        ["GET", "/connect/callback"],
        ["GET", `/connect/${"x".repeat(43)}`],
        ["GET", "/billing/return"],
        ["POST", "/webhooks/stripe"],
      ]) {
        assert.ok(!isPublic(path), path);
        assert.deepEqual(corsOf(await send(a, method, path, BROWSER)), [], `${method} ${path}`);
        const preflight = await send(a, "OPTIONS", path, BROWSER);
        assert.notEqual(preflight.status, 204, path);
        assert.deepEqual(corsOf(preflight), [], `OPTIONS ${path}`);
      }
    });

    it("shows by no header whether a deeper path, a team or a link exists", async () => {
      const stores = new MemoryStores();
      const a = app(hosted, stores);
      const token = { authorization: `Bearer ${TOKEN}` };
      const created = await send(a, "POST", "/v1/teams", token, JSON.stringify({ name: "Acme", slug: "acme" }));
      assert.equal(created.status, 201, String(created.body));
      for (const [real, madeUp] of [
        ["/webhooks/stripe", "/webhooks/other"],
        ["/billing/return", "/billing/other"],
        ["/connect/callback", "/connect/other"],
        ["/v1/me", "/v1/other"],
        ["/v1/invites/accept", "/v1/invites/other"],
        ["/v1/teams/acme", "/v1/teams/nobody"],
        ["/v1/teams/acme/monitors", "/v1/teams/nobody/monitors"],
        ["/v1/teams/acme/other", "/v1/teams/nobody/other"],
        ["/v1/teams/acme/", "/other/"],
      ]) {
        for (const path of [real, madeUp]) {
          for (const headers of [BROWSER, { ...BROWSER, ...token }]) {
            assert.deepEqual(corsOf(await send(a, "GET", path, headers)), [], path);
          }
        }
      }
    });

    it("matches a public path exactly, and only for reading", async () => {
      const seen: string[] = [];
      const a = withPublicReads(
        async (req) => {
          seen.push(`${req.method} ${req.path}`);
          return { status: 404, headers: {} };
        },
        true,
        silentLogger,
      );
      for (const path of ["/plans/", "//plans", "/Plans", "/%70lans", "/plans/../v1/me", "/openapi.yaml"]) {
        for (const method of ["GET", "OPTIONS"]) assert.deepEqual(corsOf(await send(a, method, path)), [], path);
      }
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        assert.deepEqual(corsOf(await send(a, method, "/plans")), [], method);
      }
      assert.equal(seen.length, 16, "each reached the app untouched");
    });
  });
});
