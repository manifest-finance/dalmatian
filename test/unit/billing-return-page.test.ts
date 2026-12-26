// The page Stripe Checkout and the Billing Portal send a person back to.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { ApiRequest } from "../../src/app.js";
import { BILLING_RETURN_PATH } from "../../src/billing/return-page.js";
import { API_SOURCE, ENGINE_SOURCE } from "../../src/mcp/source.js";
import { buildApp, loadConfig, MIN_STATIC_TOKEN_LENGTH } from "../../src/config.js";

const base = {
  LOOKOUT_STORE: "memory",
  LOOKOUT_TOKEN: "t".repeat(MIN_STATIC_TOKEN_LENGTH),
  LOOKOUT_TOKEN_USER_ID: "ci",
  LOOKOUT_TOKEN_EMAIL: "ci@example.com",
  LOOKOUT_OAUTH_ISSUER: "https://api.example",
  LOOKOUT_OAUTH_DEVICE_AUTHORIZATION_ENDPOINT: "https://auth.example/device",
  LOOKOUT_OAUTH_TOKEN_ENDPOINT: "https://auth.example/token",
  LOOKOUT_SECRET_KEY: randomBytes(32).toString("base64"),
};
const withMcp = {
  ...base,
  LOOKOUT_MCP_AUTHKIT_DOMAIN: "https://lookout.authkit.example",
  LOOKOUT_WORKOS_CLIENT_ID: "client_01ABC",
};

const request = (method: string, query = ""): ApiRequest => ({
  method,
  path: BILLING_RETURN_PATH,
  query: new URLSearchParams(query),
  headers: {},
  body: undefined,
});

describe("billing return page", () => {
  for (const [name, env] of [
    ["without billing or MCP configured", base],
    ["with the MCP front", withMcp],
  ] as const) {
    it(`serves a static HTML page with no sign-in, ${name}`, async () => {
      const res = await buildApp(loadConfig(env))(request("GET"));
      assert.equal(res.status, 200);
      assert.match(res.headers["content-type"], /^text\/html; charset=utf-8/);
      assert.match(String(res.body), /Go back to your terminal/);
      const csp = res.headers["content-security-policy"];
      for (const part of ["default-src 'none'", "frame-ancestors 'none'", "base-uri 'none'"]) {
        assert.ok(csp.includes(part), csp);
      }
      assert.ok(!csp.includes("unsafe-inline"));
      assert.equal(res.headers["cache-control"], "no-store");
      assert.equal(res.headers["x-content-type-options"], "nosniff");
    });
  }

  it("links the engine's and the API's source in the footer", async () => {
    const body = String((await buildApp(loadConfig(base))(request("GET"))).body);
    const footer = /<footer>([\s\S]*?)<\/footer>/.exec(body)?.[1] ?? "";
    assert.ok(
      footer.includes(`<a href="${ENGINE_SOURCE}" target="_blank" rel="noopener">engine</a> (AGPL-3.0)`),
      footer,
    );
    assert.ok(
      footer.includes(`<a href="${API_SOURCE}" target="_blank" rel="noopener">API</a> (PolyForm Shield 1.0.0)`),
      footer,
    );
  });

  it("shows Dalmatian's own mark in the header", async () => {
    const body = String((await buildApp(loadConfig(base))(request("GET"))).body);
    const header = /<header>([\s\S]*?)<\/header>/.exec(body)?.[1] ?? "";
    // usedalmatian.com/favicon.svg: the dark tile, the white face, the orange spot.
    for (const colour of ["#17160F", "#F2F0EB", "#E9A23B"]) assert.ok(header.includes(colour), header);
    assert.match(header, /<span>Dalmatian<\/span>/);
  });

  it("reads nothing from the request: the query Stripe or anyone adds is never reflected", async () => {
    const app = buildApp(loadConfig(base));
    const plain = await app(request("GET"));
    const probed = await app({
      ...request("GET", "session_id=<script>x</script>&team=acme"),
      headers: {
        cookie: "session=<script>x</script>",
        referer: "https://checkout.stripe.com/c/pay/cs_test_x",
        "user-agent": "<script>x</script>",
      },
    });
    assert.equal(probed.status, 200);
    assert.deepEqual(probed, plain);
  });

  it("answers GET only; any other method reaches the API, which has no such route", async () => {
    const res = await buildApp(loadConfig(base))(request("POST"));
    assert.equal(res.status, 404);
    assert.match(String(res.body), /no route POST \/billing\/return/);
  });
});
