// StripeHttpClient's requests (pinned Stripe-Version, form encoding, idempotency keys, 404 as null) and the Stripe
// configuration: secrets given directly or read from SSM on first use, so a deployment without them still starts.
import assert from "node:assert/strict";
import { stripeSignatureHeader } from "../../src/billing/signature.js";
import {
  formEncode,
  keyOfMode,
  STRIPE_API_VERSION,
  StripeError,
  StripeHttpClient,
  stripeModeFrom,
} from "../../src/billing/stripe.js";
import { loadConfig, stripeConfig, stripeWebhookFor } from "../../src/config.js";
import { lazy } from "../../src/secrets/parameter.js";
import { MemoryStores } from "../../src/store/memory.js";

type Seen = { url: string; method: string; headers: Record<string, string>; body: string | undefined };

function client(answers: { status: number; body: unknown }[]) {
  const seen: Seen[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    seen.push({
      url,
      method: String(init.method),
      headers: init.headers as Record<string, string>,
      body: init.body as string | undefined,
    });
    const a = answers.shift() ?? { status: 200, body: {} };
    return new Response(JSON.stringify(a.body), { status: a.status });
  }) as unknown as typeof fetch;
  return {
    seen,
    c: new StripeHttpClient({ apiKey: async () => "rk_test_key", fetch: fake, baseUrl: "https://stripe.test/" }),
  };
}

describe("stripe http client", () => {
  it("sends the key, the pinned version and form-encoded parameters", async () => {
    const { seen, c } = client([{ status: 200, body: { id: "re_1", amount: 4900, status: "pending", metadata: {} } }]);
    await c.createRefund(
      { paymentIntentId: "pi_1", amount: 4900, metadata: { cleanup: "sub_1" } },
      "dup-refund-sub_1-0",
    );
    assert.equal(seen[0].url, "https://stripe.test/v1/refunds");
    assert.equal(seen[0].method, "POST");
    assert.equal(seen[0].headers.authorization, "Bearer rk_test_key");
    assert.equal(seen[0].headers["stripe-version"], STRIPE_API_VERSION);
    assert.equal(seen[0].headers["idempotency-key"], "dup-refund-sub_1-0");
    assert.equal(seen[0].headers["content-type"], "application/x-www-form-urlencoded");
    assert.equal(seen[0].body, "payment_intent=pi_1&amount=4900&metadata%5Bcleanup%5D=sub_1");
  });

  it("puts GET parameters in the query, expands invoice payments and reads 404 as null", async () => {
    const { seen, c } = client([
      { status: 404, body: { error: { code: "resource_missing", message: "No such subscription" } } },
      { status: 200, body: { id: "in_1", amount_paid: 4900 } },
      { status: 200, body: { data: [], has_more: false } },
    ]);
    assert.equal(await c.getSubscription("sub_missing"), null);
    await c.getInvoice("in_1");
    await c.listSessions("cus_1", 1765130000);
    assert.equal(seen[0].url, "https://stripe.test/v1/subscriptions/sub_missing");
    assert.equal(seen[1].url, "https://stripe.test/v1/invoices/in_1?expand%5B0%5D=payments");
    assert.equal(
      seen[2].url,
      "https://stripe.test/v1/checkout/sessions?customer=cus_1&created%5Bgte%5D=1765130000&limit=100",
    );
  });

  it("throws StripeError for any other failure, without the key in the message", async () => {
    const { c } = client([
      { status: 400, body: { error: { code: "checkout_session_not_open", message: "not open" } } },
    ]);
    await assert.rejects(c.expireSession("cs_1"), (e: unknown) => {
      assert.ok(e instanceof StripeError);
      assert.equal(e.status, 400);
      assert.equal(e.code, "checkout_session_not_open");
      assert.ok(!e.message.includes("rk_test_key"));
      return true;
    });
  });

  it("pages refunds and refuses to answer from a partial list", async () => {
    const page = (n: number, more: boolean) => ({
      status: 200,
      body: { data: Array.from({ length: 2 }, (_, i) => ({ id: `re_${n}_${i}` })), has_more: more },
    });
    const { seen, c } = client([page(0, true), page(1, false)]);
    assert.equal((await c.listRefunds("pi_1")).length, 4);
    assert.match(seen[1].url, /starting_after=re_0_1/);
    const endless = client(Array.from({ length: 10 }, (_, i) => page(i, true)));
    await assert.rejects(endless.c.listRefunds("pi_1"), StripeError);
  });

  it("lists every subscription of a customer, ended ones included, and never answers from part of the list", async () => {
    const page = (i: number, more: boolean) => ({
      status: 200,
      body: { data: [{ id: `sub_${i}`, status: "unpaid" }], has_more: more },
    });
    const { c, seen } = client([page(0, true), page(1, false)]);
    assert.deepEqual(
      (await c.listSubscriptions("cus_1")).map((s) => s.id),
      ["sub_0", "sub_1"],
    );
    assert.match(seen[0].url, /\/v1\/subscriptions\?customer=cus_1&status=all&limit=100$/);
    assert.match(seen[1].url, /starting_after=sub_0/);
    const endless = client(Array.from({ length: 10 }, (_, i) => page(i, true)));
    await assert.rejects(endless.c.listSubscriptions("cus_1"), StripeError);
    await assert.rejects(client([{ status: 200, body: { data: [], has_more: true } }]).c.listSubscriptions("cus_1"));
    await assert.rejects(client([{ status: 404, body: {} }]).c.listSubscriptions("cus_1"), StripeError);
  });

  it("encodes nested arrays and objects", () => {
    assert.deepEqual(formEncode({ a: [1, { b: "x y" }], c: { d: true }, e: undefined }), [
      "a%5B0%5D=1",
      "a%5B1%5D%5Bb%5D=x%20y",
      "c%5Bd%5D=true",
    ]);
  });
});

describe("stripe configuration", () => {
  const base = {
    LOOKOUT_STORE: "memory",
    LOOKOUT_TOKEN: "x".repeat(40),
    LOOKOUT_TOKEN_USER_ID: "u",
    LOOKOUT_TOKEN_EMAIL: "u@example.com",
    LOOKOUT_OAUTH_ISSUER: "https://api.lookout.test",
    LOOKOUT_OAUTH_DEVICE_AUTHORIZATION_ENDPOINT: "https://auth.test/device",
    LOOKOUT_OAUTH_TOKEN_ENDPOINT: "https://auth.test/token",
    LOOKOUT_SECRET_KEY: Buffer.alloc(32).toString("base64"),
  };

  it("is absent without a webhook secret, and prefers a direct value over a parameter", () => {
    assert.equal(loadConfig(base).stripe, undefined);
    assert.deepEqual(
      stripeConfig({
        LOOKOUT_STRIPE_WEBHOOK_SECRET_PARAMETER: "/lookout-staging/api/stripe-webhook-secret",
        LOOKOUT_STRIPE_API_KEY_PARAMETER: "/lookout-staging/api/stripe-api-key",
      }),
      {
        webhookSecret: { parameter: "/lookout-staging/api/stripe-webhook-secret" },
        apiKey: { parameter: "/lookout-staging/api/stripe-api-key" },
        mode: null,
      },
    );
    assert.deepEqual(
      stripeConfig({ LOOKOUT_STRIPE_WEBHOOK_SECRET: "whsec_x", LOOKOUT_STRIPE_WEBHOOK_SECRET_PARAMETER: "/p" }),
      {
        webhookSecret: { value: "whsec_x" },
        apiKey: null,
        mode: null,
      },
    );
    assert.throws(() => stripeConfig({ LOOKOUT_STRIPE_WEBHOOK_SECRET: "w", LOOKOUT_STRIPE_API_URL: "ftp://x" }));
  });

  it("reads the webhook secret from SSM on first use, retrying a failed read and caching a good one", async () => {
    const reads: string[] = [];
    let failNext = true;
    const read = async (name: string) => {
      reads.push(name);
      if (failNext) {
        failNext = false;
        throw new Error("ParameterNotFound");
      }
      return "whsec_from_ssm";
    };
    const config = loadConfig({
      ...base,
      LOOKOUT_STRIPE_WEBHOOK_SECRET_PARAMETER: "/lookout-staging/api/stripe-webhook-secret",
    });
    const webhook = stripeWebhookFor(config, new MemoryStores(), read)!;
    assert.equal(reads.length, 0, "nothing is read before the first event");
    const body = Buffer.from("{}");
    assert.equal((await webhook(body, "t=1,v1=00")).status, 500);
    assert.equal((await webhook(body, "t=1,v1=00")).status, 400);
    assert.equal((await webhook(body, "t=1,v1=00")).status, 400);
    assert.deepEqual(reads, [
      "/lookout-staging/api/stripe-webhook-secret",
      "/lookout-staging/api/stripe-webhook-secret",
    ]);
  });

  it("takes LOOKOUT_STRIPE_MODE as test or live only", () => {
    assert.equal(stripeModeFrom(undefined), null);
    assert.equal(stripeModeFrom(""), null);
    assert.equal(stripeModeFrom("test"), "test");
    assert.equal(stripeModeFrom("live"), "live");
    assert.throws(() => stripeModeFrom("sandbox"), /LOOKOUT_STRIPE_MODE must be "test" or "live"/);
    assert.equal(stripeConfig({ LOOKOUT_STRIPE_WEBHOOK_SECRET: "w", LOOKOUT_STRIPE_MODE: "live" })!.mode, "live");
    assert.throws(() => loadConfig({ ...base, LOOKOUT_STRIPE_WEBHOOK_SECRET: "w", LOOKOUT_STRIPE_MODE: "Live" }));
  });

  it("refuses an API key of the other mode without naming it, and reads again on the next use", async () => {
    const keys = ["rk_test_stale", "unset", "sk_live_x", "rk_live_fresh"];
    const get = lazy(keyOfMode("live", async () => keys.shift()!));
    for (const _ of [1, 2]) {
      const err = await get().then(
        () => null,
        (e: Error) => e,
      );
      assert.match(err!.message, /not a live-mode key \(LOOKOUT_STRIPE_MODE=live\)/);
      assert.doesNotMatch(err!.message, /rk_test_stale|unset/);
    }
    assert.equal(await get(), "sk_live_x");
    assert.equal(await get(), "sk_live_x", "a key of the mode is kept");
    assert.equal(await keyOfMode(null, async () => "anything")(), "anything", "no mode, no check");
    assert.equal(await keyOfMode("test", async () => "rk_test_ok")(), "rk_test_ok");
    await assert.rejects(keyOfMode("test", async () => "rk_live_x")(), /not a test-mode key/);
  });

  it("the webhook in live mode calls Stripe only with a live key read after the refusal", async () => {
    const values: Record<string, string[]> = {
      "/lookout-staging/api/stripe-webhook-secret": ["whsec_live"],
      "/lookout-staging/api/stripe-api-key": ["rk_test_cached", "rk_live_new"],
    };
    const reads: string[] = [];
    const read = async (name: string) => {
      reads.push(name);
      const v = values[name]!;
      return v.length > 1 ? v.shift()! : v[0]!;
    };
    const config = loadConfig({
      ...base,
      LOOKOUT_STRIPE_WEBHOOK_SECRET_PARAMETER: "/lookout-staging/api/stripe-webhook-secret",
      LOOKOUT_STRIPE_API_KEY_PARAMETER: "/lookout-staging/api/stripe-api-key",
      LOOKOUT_STRIPE_MODE: "live",
    });
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_u: string, init: RequestInit) => {
      seen.push((init.headers as Record<string, string>).authorization);
      return new Response(JSON.stringify({ error: { type: "invalid_request_error", code: "resource_missing" } }), {
        status: 404,
      });
    }) as unknown as typeof fetch;
    try {
      const webhook = stripeWebhookFor(config, new MemoryStores(), read)!;
      const body = Buffer.from(
        JSON.stringify({
          id: "evt_1",
          type: "invoice.paid",
          livemode: true,
          data: {
            object: { id: "in_1", object: "invoice", parent: { subscription_details: { subscription: "sub_1" } } },
          },
        }),
      );
      const sign = () => stripeSignatureHeader(body, "whsec_live", Math.floor(Date.now() / 1000));
      const first = await webhook(body, sign());
      assert.equal(first.status, 500, "the stale test key is refused, so Stripe retries");
      assert.deepEqual(seen, [], "no Stripe call with the test key");
      await webhook(body, sign());
      assert.deepEqual(seen, ["Bearer rk_live_new"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("lazy shares one read between concurrent callers", async () => {
    let n = 0;
    const get = lazy(async () => ++n);
    assert.deepEqual(await Promise.all([get(), get(), get()]), [1, 1, 1]);
  });
});
