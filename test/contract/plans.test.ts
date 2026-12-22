// The plan catalogue: GET /v1/plans, ported from lookout-skills mock/plans.test.ts (v0.3.0), the acceptance
// suite for this route, against the production app over the in-memory store with the fake Stripe. Every response is
// checked against the contract. Where the mock flips a switch the real app has no equivalent for, the port uses the
// real app's way to the same state: billing off is a server with no Stripe configuration, and a failed price lookup
// is a refused or lost Stripe call. The listing keeps a read price for PRICE_CACHE_MS, so a test that changes a price
// moves the clock past it first; the caching itself is covered at the end.
import assert from "node:assert/strict";
import { plansCacheControl, PRICE_CACHE_MS } from "../../src/billing/catalogue.js";
import type { StripePrice } from "../../src/billing/stripe.js";
import { assertMatchesContract } from "../../src/contract/openapi.js";
import { FakeStripe } from "../support/fake-stripe.js";
import { startTestServer, USERS, type TestServer } from "../support/server.js";

const PLANS = "/v1/plans";
const UPGRADE = "/v1/teams/{team}/upgrade";
const RETURN_URL = "https://lookout.test/billing/return";
const PRO_PRICE = { amount: 2900, currency: "usd", interval: "month", interval_count: 1 };
const PRO_KEY = "lookout_pro_monthly";

describe("GET /v1/plans", () => {
  let clock: number;
  let stripe: FakeStripe;
  let srv: TestServer;
  beforeEach(async () => {
    clock = Date.parse("2026-12-10T18:00:00Z");
    stripe = new FakeStripe();
    stripe.clock = () => clock;
    srv = await startTestServer({ now: () => clock, billing: { stripe, returnUrl: RETURN_URL } });
  });
  afterEach(async () => {
    await srv.close();
  });

  async function list(token: string | null = USERS.dev.token, on: TestServer = srv) {
    const res = await fetch(on.url + PLANS, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    const text = await res.text();
    const body = text ? JSON.parse(text) : undefined;
    assertMatchesContract("GET", PLANS, res.status, body);
    return { status: res.status, body, headers: res.headers };
  }
  async function upgrade(plan: string) {
    const res = await fetch(srv.url + "/v1/teams/acme/upgrade", {
      method: "POST",
      headers: { authorization: `Bearer ${USERS.dev.token}`, "content-type": "application/json" },
      body: JSON.stringify({ plan }),
    });
    const body = await res.json();
    assertMatchesContract("POST", UPGRADE, res.status, body);
    return { status: res.status, body };
  }
  const setPrice = (p: Omit<StripePrice, "id">) => stripe.prices.set(PRO_KEY, { id: "price_pro", ...p });
  const lookups = () => stripe.calls.filter((c) => c.method === "priceForLookupKey").length;
  const sessions = () => stripe.calls.filter((c) => c.method === "createSession").length;
  /** Every attempt row stored for acme, whatever the team's current pointer says. */
  const attemptStates = () =>
    [...srv.stores.billing.attempts.values()].filter((a) => a.team === "acme").map((a) => a.state);
  const pastCache = () => {
    clock += PRICE_CACHE_MS;
  };

  it("lists every plan with its limit, whether it can be bought, and the paid plan's price", async () => {
    const r = await list();
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, {
      plans: [
        { plan: "unclaimed", limit: 3, purchasable: false, price: null },
        { plan: "personal", limit: 10, purchasable: false, price: null },
        { plan: "pro", limit: 100, purchasable: true, price: PRO_PRICE },
      ],
    });
  });

  it("needs a bearer the API accepts", async () => {
    assert.equal((await list(null)).status, 401);
    assert.equal((await list("not-a-token")).status, 401);
  });

  it("is the same for a person in no team and for a team token: it carries no team data", async () => {
    const res = await fetch(srv.url + "/v1/teams/acme/tokens", {
      method: "POST",
      headers: { authorization: `Bearer ${USERS.dev.token}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "ci" }),
    });
    assert.equal(res.status, 201);
    const issued = (await res.json()) as { token: unknown };
    // list() falls back to the person's token for a missing value, so the team token must be real for this to test anything.
    assert.ok(typeof issued.token === "string" && issued.token.startsWith("lkt_"), "a team token was issued");
    const person = await list();
    const noTeam = await list(USERS.solo.token);
    const teamToken = await list(issued.token as string);
    assert.equal(noTeam.status, 200);
    assert.equal(teamToken.status, 200);
    assert.deepEqual(noTeam.body, person.body);
    assert.deepEqual(teamToken.body, person.body);
    const text = JSON.stringify(person.body);
    for (const leak of ["acme", "lookup", "price_", "cus_", "sub_", PRO_KEY]) assert.ok(!text.includes(leak), leak);
  });

  it("lists a paid plan with a null price when billing is off, and never fails for it", async () => {
    const off = await startTestServer({ now: () => clock });
    try {
      const r = await list(USERS.dev.token, off);
      assert.equal(r.status, 200);
      assert.deepEqual(
        r.body.plans.find((p: { plan: string }) => p.plan === "pro"),
        { plan: "pro", limit: 100, purchasable: true, price: null },
      );
    } finally {
      await off.close();
    }
  });

  it("answers a null price when Stripe has no active price or the lookup fails", async () => {
    stripe.refuse("priceForLookupKey");
    assert.equal((await list()).body.plans[2].price, null);
    stripe.loseResponse("priceForLookupKey");
    assert.equal((await list()).body.plans[2].price, null);
    stripe.prices.delete(PRO_KEY);
    const r = await list();
    assert.equal(r.status, 200);
    assert.equal(r.body.plans[2].price, null);
  });

  it("POST /upgrade accepts each plan listed as purchasable and refuses each plan listed as not", async () => {
    const { plans } = (await list()).body as { plans: { plan: string; purchasable: boolean }[] };
    for (const p of plans) {
      // A pending attempt for another plan is expired and replaced, so each purchasable plan gets its own 201.
      assert.equal((await upgrade(p.plan)).status, p.purchasable ? 201 : 422, p.plan);
    }
    assert.equal((await upgrade("enterprise")).status, 422); // not in the listing at all
  });

  const TIERED = { unit_amount: null, currency: "usd", recurring: { interval: "month", interval_count: 1 } }; // tiered or metered
  const ONE_TIME = { unit_amount: 2900, currency: "usd", recurring: null };

  it("answers a null price for an active price that is not a flat recurring amount", async () => {
    for (const unsupported of [TIERED, ONE_TIME]) {
      setPrice(unsupported);
      pastCache();
      const r = await list();
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.plans[2], { plan: "pro", limit: 100, purchasable: true, price: null });
    }
  });

  it("POST /upgrade starts a checkout for a recurring price with no flat amount: the route reads only the price id", async () => {
    setPrice(TIERED);
    const r = await upgrade("pro");
    assert.equal(r.status, 201);
    assert.equal(r.body.state, "pending");
    assert.equal(stripe.sessions.size, 1);
  });

  it("POST /upgrade answers 503 for a one-time price: Stripe refuses it in subscription-mode Checkout", async () => {
    setPrice(ONE_TIME);
    const r = await upgrade("pro");
    assert.equal(r.status, 503);
    assert.equal(r.body.error.code, "internal");
    // The attempt was reserved before the create call failed, and no session exists; recovery later abandons it.
    assert.equal(stripe.sessions.size, 0);
    assert.deepEqual(attemptStates(), ["reserving"]);
  });

  it("POST /upgrade answers 503 and reserves nothing for a listed plan the deployment cannot price", async () => {
    stripe.prices.delete(PRO_KEY);
    assert.equal((await list()).body.plans[2].price, null);
    const r = await upgrade("pro");
    assert.equal(r.status, 503);
    assert.deepEqual(r.body, { error: { code: "internal", message: "plan pro cannot be bought yet" } });
    assert.deepEqual(attemptStates(), []);
    assert.equal(stripe.sessions.size, 0);
    stripe.refuse("priceForLookupKey");
    assert.equal((await upgrade("pro")).status, 503);
    assert.deepEqual(attemptStates(), []);
    assert.equal((await srv.stores.billing.get("acme")).currentAttemptId, null);
    assert.equal(sessions(), 0);
  });

  it("the contract refuses a listing that leaks fields or misstates a price", () => {
    const ok = { plans: [{ plan: "pro", limit: 100, purchasable: true, price: PRO_PRICE }] };
    assertMatchesContract("GET", PLANS, 200, ok);
    const bad = [
      { plans: [{ ...ok.plans[0], lookup_key: PRO_KEY }] },
      { plans: [{ ...ok.plans[0], price: { ...PRO_PRICE, amount: 29.0 + 0.5 } }] },
      { plans: [{ ...ok.plans[0], price: { ...PRO_PRICE, currency: "USD" } }] },
      { plans: [{ ...ok.plans[0], price: { ...PRO_PRICE, interval: "fortnight" } }] },
      { plans: [{ ...ok.plans[0], price: { ...PRO_PRICE, price_id: "price_123" } }] },
      { plans: [{ plan: "pro", limit: 100, price: null }] },
      { plans: [{ plan: "personal", limit: 10, purchasable: false, price: PRO_PRICE }] },
    ];
    for (const body of bad)
      assert.throws(() => assertMatchesContract("GET", PLANS, 200, body), /mismatch/, JSON.stringify(body));
  });

  // Beyond the mock: the listing is cheap to call repeatedly.
  describe("caching", () => {
    it("reuses a read price within PRICE_CACHE_MS, reads it again after, and marks the response cacheable", async () => {
      const first = await list();
      assert.equal(first.headers.get("cache-control"), plansCacheControl(60));
      await list(USERS.solo.token);
      assert.equal(lookups(), 1, "one Stripe call for two listings");
      setPrice({ unit_amount: 4900, currency: "usd", recurring: { interval: "month", interval_count: 1 } });
      clock += PRICE_CACHE_MS - 1;
      assert.equal((await list()).body.plans[2].price.amount, 2900, "still the cached price");
      clock += 1;
      assert.equal((await list()).body.plans[2].price.amount, 4900);
      assert.equal(lookups(), 2);
    });

    it("keeps a missing price for the same time, and never keeps a failed lookup", async () => {
      stripe.refuse("priceForLookupKey");
      assert.equal((await list()).body.plans[2].price, null);
      assert.deepEqual((await list()).body.plans[2].price, PRO_PRICE, "the failure was not kept");
      assert.equal(lookups(), 2);
      pastCache();
      stripe.prices.delete(PRO_KEY);
      assert.equal((await list()).body.plans[2].price, null);
      setPrice({ unit_amount: 2900, currency: "usd", recurring: { interval: "month", interval_count: 1 } });
      assert.equal((await list()).body.plans[2].price, null, "the missing price is kept until it ages out");
      pastCache();
      assert.deepEqual((await list()).body.plans[2].price, PRO_PRICE);
    });

    it("gives a client only what is left of the server's cache, so a price is never more than PRICE_CACHE_MS old", async () => {
      await list();
      setPrice({ unit_amount: 4900, currency: "usd", recurring: { interval: "month", interval_count: 1 } });
      clock += 20_000;
      assert.equal((await list()).headers.get("cache-control"), plansCacheControl(40));
      clock += 19_999; // 39.999 s in: 20.001 s left, rounded down
      assert.equal((await list()).headers.get("cache-control"), plansCacheControl(20));
      clock = clock - 39_999 + PRICE_CACHE_MS - 1; // the last millisecond of the server's TTL
      const last = await list();
      assert.equal(last.body.plans[2].price.amount, 2900, "still the old price");
      assert.equal(last.headers.get("cache-control"), plansCacheControl(0));
      clock += 1;
      const fresh = await list();
      assert.equal(fresh.body.plans[2].price.amount, 4900);
      assert.equal(fresh.headers.get("cache-control"), plansCacheControl(60));
    });

    it("tells a client not to reuse a listing whose price lookup failed", async () => {
      stripe.refuse("priceForLookupKey");
      const r = await list();
      assert.equal(r.body.plans[2].price, null);
      assert.equal(r.headers.get("cache-control"), plansCacheControl(0));
    });

    it("a listing with no Stripe configuration, which reads no price, keeps the full lifetime", async () => {
      const off = await startTestServer({ now: () => clock });
      try {
        assert.equal((await list(USERS.dev.token, off)).headers.get("cache-control"), plansCacheControl(60));
      } finally {
        await off.close();
      }
    });

    it("shares one Stripe call among concurrent listings that miss the cache, and one failure among them", async () => {
      // The fake answers at once, so hold each lookup open long enough for every request of a burst to arrive.
      const answer = stripe.priceForLookupKey.bind(stripe);
      stripe.priceForLookupKey = async (key: string) => {
        const result = answer(key);
        await new Promise((done) => setTimeout(done, 100));
        return result;
      };
      const burst = await Promise.all([list(), list(USERS.solo.token), list(), list()]);
      for (const r of burst) assert.deepEqual(r.body.plans[2].price, PRO_PRICE);
      assert.equal(lookups(), 1, "one lookup for four concurrent misses");
      pastCache();
      stripe.refuse("priceForLookupKey");
      const failed = await Promise.all([list(), list(), list()]);
      for (const r of failed) assert.equal(r.body.plans[2].price, null);
      assert.equal(lookups(), 2, "the failed lookup was shared too");
      assert.deepEqual((await list()).body.plans[2].price, PRO_PRICE, "and not kept");
      assert.equal(lookups(), 3);
    });

    it("ages the cache on the elapsed clock: rolling the wall clock back does not extend a price's freshness", async () => {
      let wall = clock;
      let elapsed = 0;
      const own = new FakeStripe();
      own.clock = () => wall;
      const s = await startTestServer({
        now: () => wall,
        elapsed: () => elapsed,
        billing: { stripe: own, returnUrl: RETURN_URL },
      });
      try {
        assert.equal((await list(USERS.dev.token, s)).headers.get("cache-control"), plansCacheControl(60));
        own.prices.set(PRO_KEY, { id: "price_pro", ...{ unit_amount: 4900, currency: "usd", recurring: { interval: "month", interval_count: 1 } } });
        elapsed += 50_000;
        wall -= 20_000; // 50 s have passed, but the wall clock says 30 s since the read
        const r = await list(USERS.dev.token, s);
        assert.equal(r.body.plans[2].price.amount, 2900);
        assert.equal(r.headers.get("cache-control"), plansCacheControl(10), "10 s left of 60, not 30");
        elapsed += 10_000;
        assert.equal((await list(USERS.dev.token, s)).body.plans[2].price.amount, 4900, "expired at 60 s elapsed");
      } finally {
        await s.close();
      }
    });

    it("treats an entry as expired if the elapsed clock ever reads earlier than the entry", async () => {
      let elapsed = 1_000_000;
      const s = await startTestServer({
        now: () => clock,
        elapsed: () => elapsed,
        billing: { stripe, returnUrl: RETURN_URL },
      });
      try {
        await list(USERS.dev.token, s);
        elapsed -= 1;
        const r = await list(USERS.dev.token, s);
        assert.equal(lookups(), 2, "read again, not served from an entry of negative age");
        assert.equal(r.headers.get("cache-control"), plansCacheControl(60));
      } finally {
        await s.close();
      }
    });

    it("forbids stale reuse once the freshness lifetime runs out", async () => {
      assert.equal((await list()).headers.get("cache-control"), "private, max-age=60, must-revalidate");
      stripe.refuse("priceForLookupKey");
      pastCache();
      assert.equal((await list()).headers.get("cache-control"), "private, max-age=0, must-revalidate");
    });

    it("a cached price does not let POST /upgrade skip its own lookup", async () => {
      await list();
      stripe.prices.delete(PRO_KEY);
      assert.equal((await upgrade("pro")).status, 503);
    });
  });
});
