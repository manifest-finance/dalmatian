// The Stripe calls the upgrade routes add to StripeHttpClient (src/billing/stripe.ts), and their configuration
// (billingFor), against a recorded fetch: no network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  isRetryable,
  PORTAL_CONFIGURATION_MAX_PAGES,
  StripeError,
  StripeHttpClient,
  STRIPE_API_VERSION,
} from "../../src/billing/stripe.js";
import { billingFor, loadConfig, MIN_STATIC_TOKEN_LENGTH } from "../../src/config.js";

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

function recorder(responses: { status: number; body: unknown }[]) {
  const sent: Sent[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    sent.push({
      url,
      method: init.method!,
      headers: init.headers as Record<string, string>,
      body: init.body as string | undefined,
    });
    const r = responses.shift();
    if (!r) throw new TypeError("fetch failed");
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  return { sent, fetchFn };
}

const KEY = "rk_test_" + "k".repeat(24);
const client = (fetchFn: typeof fetch) =>
  new StripeHttpClient({ apiKey: async () => KEY, fetch: fetchFn, baseUrl: "https://stripe.test" });

describe("StripeHttpClient: transport failures and the request budget", () => {
  it("a body lost after the headers is a retryable network error, not a plain TypeError", async () => {
    const fetchFn = (async () =>
      new Response(new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }), {
        status: 200,
      })) as unknown as typeof fetch;
    const err = await client(fetchFn)
      .createSession({ mode: "subscription" }, "upgrade-upg_x")
      .then(
        () => assert.fail("expected a rejection"),
        (e: unknown) => e,
      );
    assert.ok(err instanceof StripeError, String(err));
    assert.equal(err.status, 0);
    assert.ok(isRetryable(err));
  });

  it("a bounded client makes no call once its budget is spent", async () => {
    let t = 1_000_000;
    const { sent, fetchFn } = recorder([{ status: 200, body: { id: "cus_1" } }]);
    const c = new StripeHttpClient({ apiKey: async () => KEY, fetch: fetchFn, now: () => t }).bounded(5000);
    t += 5000;
    const err = await c.createCustomer("acme", "customer-acme").then(
      () => assert.fail("expected a rejection"),
      (e: unknown) => e,
    );
    assert.ok(err instanceof StripeError && err.status === 0 && isRetryable(err), String(err));
    assert.equal(err.timedOut, true, "no time left is the client's own deadline");
    assert.equal(sent.length, 0);
  });

  it("a bounded client cuts a hanging call off at the deadline, inside its per-call timeout", async () => {
    const hanging = ((_url: string, init: RequestInit) =>
      new Promise((_, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      })) as unknown as typeof fetch;
    const c = new StripeHttpClient({ apiKey: async () => KEY, fetch: hanging, timeoutMs: 10_000 }).bounded(50);
    const begun = Date.now();
    const err = await c.priceForLookupKey("lookout_pro_monthly").then(
      () => assert.fail("expected a rejection"),
      (e: unknown) => e,
    );
    assert.ok(err instanceof StripeError && err.status === 0, String(err));
    assert.equal(err.timedOut, true, "the client's own timer fired");
    assert.ok(Date.now() - begun < 2000, "cut off by the 50 ms budget, not the 10 s timeout");
  });

  // A dropped socket is status 0 as well, but only the client's own timer may read as timed out.
  it("a network error while the call's timer is still running is not timed out", async () => {
    let signal: AbortSignal | undefined;
    const dropped = ((_url: string, init: RequestInit) => {
      signal = init.signal ?? undefined;
      return Promise.reject(new TypeError("socket hang up"));
    }) as unknown as typeof fetch;
    const c = new StripeHttpClient({ apiKey: async () => KEY, fetch: dropped }).bounded(5000);
    const err = await c.createCustomer("acme", "customer-acme").then(
      () => assert.fail("expected a rejection"),
      (e: unknown) => e,
    );
    assert.ok(err instanceof StripeError && err.status === 0 && isRetryable(err), String(err));
    assert.equal(signal?.aborted, false, "the signal was live when the socket dropped");
    assert.equal(err.timedOut, false);
  });

  it("a slow first key read spends the same budget: a bounded call does not wait past its deadline for the key", async () => {
    let fetched = 0;
    const fetchFn = (async () => {
      fetched++;
      return Response.json({ id: "cus_1" });
    }) as unknown as typeof fetch;
    const slowKey = () => new Promise<string>((done) => setTimeout(() => done(KEY), 150));
    const c = new StripeHttpClient({ apiKey: slowKey, fetch: fetchFn }).bounded(30);
    const begun = Date.now();
    const err = await c.createCustomer("acme", "customer-acme").then(
      () => assert.fail("expected a rejection"),
      (e: unknown) => e,
    );
    const took = Date.now() - begun;
    assert.ok(err instanceof StripeError && err.status === 0 && isRetryable(err), String(err));
    assert.ok(took < 120, `gave up after ${took} ms, at the 30 ms budget rather than the 150 ms key read`);
    assert.equal(err.timedOut, true);
    assert.equal(fetched, 0);
  });

  it("a key read that fails on its own keeps its error", async () => {
    const { fetchFn } = recorder([]);
    const c = new StripeHttpClient({
      apiKey: () => Promise.reject(new Error("ParameterNotFound")),
      fetch: fetchFn,
    }).bounded(5000);
    await assert.rejects(c.createCustomer("acme", "customer-acme"), /ParameterNotFound/);
  });

  it("bounding a bounded client keeps the earlier deadline", async () => {
    let t = 0;
    const { sent, fetchFn } = recorder([{ status: 200, body: { id: "cus_1" } }]);
    const c = new StripeHttpClient({ apiKey: async () => KEY, fetch: fetchFn, now: () => t })
      .bounded(1000)
      .bounded(60_000);
    t = 1000;
    await assert.rejects(c.createCustomer("acme", "customer-acme"), StripeError);
    assert.equal(sent.length, 0);
  });
});

describe("StripeHttpClient: upgrade calls", () => {
  it("creates a Checkout Session from form-shaped parameters, keyed, at the pinned version", async () => {
    const { sent, fetchFn } = recorder([{ status: 200, body: { id: "cs_1", status: "open" } }]);
    const s = await client(fetchFn).createSession(
      { mode: "subscription", "line_items[0][price]": "price_1", "metadata[attempt_id]": "upg_x" },
      "upgrade-upg_x",
    );
    assert.equal(s.id, "cs_1");
    assert.equal(sent[0].url, "https://stripe.test/v1/checkout/sessions");
    assert.equal(sent[0].method, "POST");
    assert.equal(sent[0].headers["idempotency-key"], "upgrade-upg_x");
    assert.equal(sent[0].headers["stripe-version"], STRIPE_API_VERSION);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(sent[0].body)), {
      mode: "subscription",
      "line_items[0][price]": "price_1",
      "metadata[attempt_id]": "upg_x",
    });
  });

  it("creates a keyed Customer with metadata.team", async () => {
    const { sent, fetchFn } = recorder([{ status: 200, body: { id: "cus_1" } }]);
    assert.equal(await client(fetchFn).createCustomer("acme", "customer-acme"), "cus_1");
    assert.equal(sent[0].url, "https://stripe.test/v1/customers");
    assert.equal(sent[0].headers["idempotency-key"], "customer-acme");
    assert.deepEqual(Object.fromEntries(new URLSearchParams(sent[0].body)), { "metadata[team]": "acme" });
  });

  it("creates a keyed Customer with an email when given one", async () => {
    const { sent, fetchFn } = recorder([{ status: 200, body: { id: "cus_1" } }]);
    assert.equal(await client(fetchFn).createCustomer("acme", "customer-acme-0123", "dev@example.com"), "cus_1");
    assert.equal(sent[0].headers["idempotency-key"], "customer-acme-0123");
    assert.deepEqual(Object.fromEntries(new URLSearchParams(sent[0].body)), {
      email: "dev@example.com",
      "metadata[team]": "acme",
    });
  });

  it("finds an active price by lookup_key, with only the fields the API reads, or null", async () => {
    const recurring = { interval: "month", interval_count: 1, usage_type: "licensed", meter: null };
    const { sent, fetchFn } = recorder([
      {
        status: 200,
        body: {
          data: [
            {
              id: "price_1",
              unit_amount: 2900,
              currency: "usd",
              recurring,
              lookup_key: "lookout_pro_monthly",
              product: "prod_1",
            },
          ],
        },
      },
      { status: 200, body: { data: [] } },
      { status: 200, body: { data: [{ id: "price_2", unit_amount: null, currency: "usd", recurring: null }] } },
    ]);
    const c = client(fetchFn);
    assert.deepEqual(await c.priceForLookupKey("lookout_pro_monthly"), {
      id: "price_1",
      unit_amount: 2900,
      currency: "usd",
      recurring: { interval: "month", interval_count: 1 },
    });
    const q = new URL(sent[0].url).searchParams;
    assert.equal(sent[0].method, "GET");
    assert.equal(q.get("lookup_keys[0]"), "lookout_pro_monthly");
    assert.equal(q.get("active"), "true");
    assert.equal(await c.priceForLookupKey("missing"), null);
    assert.deepEqual(await c.priceForLookupKey("one_time"), {
      id: "price_2",
      unit_amount: null,
      currency: "usd",
      recurring: null,
    });
  });

  it("creates a Billing Portal session under the given configuration and returns its URL", async () => {
    const { sent, fetchFn } = recorder([{ status: 200, body: { url: "https://billing.stripe.com/p/session/x" } }]);
    assert.equal(
      await client(fetchFn).createPortalSession("cus_1", "https://lookout.test/r", "bpc_1"),
      "https://billing.stripe.com/p/session/x",
    );
    assert.equal(sent[0].url, "https://stripe.test/v1/billing_portal/sessions");
    assert.deepEqual(Object.fromEntries(new URLSearchParams(sent[0].body)), {
      customer: "cus_1",
      return_url: "https://lookout.test/r",
      configuration: "bpc_1",
    });
  });

  it("lists every marked, active portal configuration, default or not, across pages", async () => {
    const { sent, fetchFn } = recorder([
      {
        status: 200,
        body: {
          data: [
            { id: "bpc_other", active: true, metadata: { lookout_portal: "something-else" } },
            { id: "bpc_none", active: true, metadata: {} },
            { id: "bpc_off", active: false, metadata: { lookout_portal: "api" } },
            { id: "bpc_default", active: true, is_default: true, metadata: { lookout_portal: "api" } },
            { id: "bpc_default_unmarked", active: true, is_default: true, metadata: {} },
            { id: "bpc_a", active: true, metadata: { lookout_portal: "api", environment: "staging" } },
          ],
          has_more: true,
        },
      },
      {
        status: 200,
        body: { data: [{ id: "bpc_b", active: true, metadata: { lookout_portal: "api" } }], has_more: false },
      },
    ]);
    assert.deepEqual(await client(fetchFn).portalConfigurations(), ["bpc_default", "bpc_a", "bpc_b"]);
    const q0 = new URL(sent[0].url).searchParams;
    assert.equal(sent[0].method, "GET");
    assert.equal(new URL(sent[0].url).pathname, "/v1/billing_portal/configurations");
    assert.equal(q0.get("active"), "true");
    assert.equal(q0.get("is_default"), null, "the default is listed too; the marker decides");
    assert.equal(q0.get("starting_after"), null);
    assert.equal(
      new URL(sent[1].url).searchParams.get("starting_after"),
      "bpc_a",
      "the next page starts after the last id",
    );
  });

  it("throws when the configuration list does not end within its page limit", async () => {
    const pages = Array.from({ length: PORTAL_CONFIGURATION_MAX_PAGES }, (_, i) => ({
      status: 200,
      body: { data: [{ id: `bpc_${i}`, active: true, metadata: {} }], has_more: true },
    }));
    const { sent, fetchFn } = recorder(pages);
    await assert.rejects(client(fetchFn).portalConfigurations(), /did not end/);
    assert.equal(sent.length, PORTAL_CONFIGURATION_MAX_PAGES);
  });

  it("isRetryable: a network error, 409, 429 and 5xx are worth the same keyed request again; other refusals not", () => {
    for (const [status, retry] of [
      [0, true],
      [409, true],
      [429, true],
      [500, true],
      [503, true],
      [400, false],
      [401, false],
      [404, false],
    ] as const) {
      assert.equal(isRetryable(new StripeError(status, null, "x")), retry, `status ${status}`);
    }
    assert.equal(isRetryable(new Error("not stripe")), false);
  });
});

describe("billing configuration", () => {
  const base = {
    LOOKOUT_STORE: "memory",
    LOOKOUT_TOKEN: "t".repeat(MIN_STATIC_TOKEN_LENGTH),
    LOOKOUT_TOKEN_USER_ID: "ci",
    LOOKOUT_TOKEN_EMAIL: "ci@example.com",
    LOOKOUT_OAUTH_ISSUER: "https://auth.example",
    LOOKOUT_OAUTH_DEVICE_AUTHORIZATION_ENDPOINT: "https://auth.example/device",
    LOOKOUT_OAUTH_TOKEN_ENDPOINT: "https://auth.example/token",
    LOOKOUT_SECRET_KEY: randomBytes(32).toString("base64"),
  };
  const PARAM = "/lookout-staging/api/stripe-api-key";
  const stripeEnv = {
    LOOKOUT_STRIPE_WEBHOOK_SECRET_PARAMETER: "/lookout-staging/api/stripe-webhook-secret",
    LOOKOUT_STRIPE_API_KEY_PARAMETER: PARAM,
  };

  it("is off without a Stripe API key or without a return URL", () => {
    assert.equal(billingFor(loadConfig(base)), null);
    assert.equal(billingFor(loadConfig({ ...base, ...stripeEnv })), null);
    assert.equal(billingFor(loadConfig({ ...base, LOOKOUT_BILLING_RETURN_URL: "https://x.example/r" })), null);
  });

  it("pauses new checkouts only when LOOKOUT_CHECKOUT_PAUSED is true, keeping the client the portal needs", () => {
    const on = { ...base, ...stripeEnv, LOOKOUT_BILLING_RETURN_URL: "https://x.example/r" };
    assert.equal(billingFor(loadConfig(on))!.checkoutPaused, false);
    assert.equal(billingFor(loadConfig({ ...on, LOOKOUT_CHECKOUT_PAUSED: "false" }))!.checkoutPaused, false);
    const paused = billingFor(loadConfig({ ...on, LOOKOUT_CHECKOUT_PAUSED: "true" }));
    assert.ok(paused, "the Stripe client and return URL stay configured");
    assert.equal(paused.returnUrl, "https://x.example/r");
    assert.equal(paused.checkoutPaused, true);
    for (const v of ["1", "yes", "TRUE"]) {
      assert.throws(() => loadConfig({ ...on, LOOKOUT_CHECKOUT_PAUSED: v }), /LOOKOUT_CHECKOUT_PAUSED/);
    }
  });

  it("refuses a return URL that is not https", () => {
    assert.throws(() => loadConfig({ ...base, LOOKOUT_BILLING_RETURN_URL: "http://x.example/r" }), /https URL/);
    assert.throws(() => loadConfig({ ...base, LOOKOUT_BILLING_RETURN_URL: "https://x.example/r?a=1" }), /https URL/);
  });

  it("in live mode, refuses a test key from the parameter and calls Stripe only once a live one is there", async () => {
    const c = loadConfig({
      ...base,
      ...stripeEnv,
      LOOKOUT_STRIPE_MODE: "live",
      LOOKOUT_BILLING_RETURN_URL: "https://x.example/r",
    });
    const stored = ["rk_test_stale", "rk_live_value"];
    const billing = billingFor(c, async () => (stored.length > 1 ? stored.shift()! : stored[0]!))!;
    const seen: string[] = [];
    (billing.stripe as unknown as { fetch: typeof fetch }).fetch = (async (_u: string, init: RequestInit) => {
      seen.push((init.headers as Record<string, string>).authorization);
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    await assert.rejects(billing.stripe.priceForLookupKey("k"), /not a live-mode key/);
    assert.deepEqual(seen, []);
    await billing.stripe.priceForLookupKey("k");
    assert.deepEqual(seen, ["Bearer rk_live_value"]);
  });

  it("reads the key parameter on the first call, keeps it, and retries a failed read", async () => {
    const c = loadConfig({ ...base, ...stripeEnv, LOOKOUT_BILLING_RETURN_URL: "https://x.example/r" });
    const reads: string[] = [];
    let fail = true;
    const billing = billingFor(c, async (name) => {
      reads.push(name);
      if (fail) throw new Error("throttled");
      return "rk_test_value";
    })!;
    assert.equal(billing.returnUrl, "https://x.example/r");
    assert.deepEqual(reads, [], "nothing is read at build time");
    const seen: string[] = [];
    (billing.stripe as unknown as { fetch: typeof fetch }).fetch = (async (_u: string, init: RequestInit) => {
      seen.push((init.headers as Record<string, string>).authorization);
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    await assert.rejects(billing.stripe.priceForLookupKey("k"), /throttled/);
    fail = false;
    await billing.stripe.priceForLookupKey("k");
    await billing.stripe.priceForLookupKey("k");
    assert.deepEqual(reads, [PARAM, PARAM]);
    assert.deepEqual(seen, ["Bearer rk_test_value", "Bearer rk_test_value"]);
  });
});
