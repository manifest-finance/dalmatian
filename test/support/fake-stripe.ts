// An in-memory Stripe for the billing tests: the StripeClient seam (src/billing/stripe.ts) over maps of the objects a
// test arranges, returning the same shapes as the pinned API version. It records every call, honours idempotency keys
// on refunds, and can be told to fail a method, so a test can drive a cleanup through a failure and its retry.
import type {
  Metadata,
  StripeCheckoutSession,
  StripeClient,
  StripeInvoice,
  StripePrice,
  StripeRefund,
  StripeSubscription,
} from "../../src/billing/stripe.js";
import { StripeError } from "../../src/billing/stripe.js";

type Method = keyof StripeClient;

export class FakeStripe implements StripeClient {
  readonly subscriptions = new Map<string, StripeSubscription>();
  readonly sessions = new Map<string, StripeCheckoutSession>();
  readonly invoices = new Map<string, StripeInvoice>();
  readonly refunds = new Map<string, StripeRefund>();
  readonly calls: { method: Method; args: unknown[] }[] = [];
  /** Refunds by idempotency key: a repeated key returns the refund the first call made. */
  readonly refundKeys = new Map<string, string>();
  /** The status a newly created refund gets. */
  newRefundStatus: StripeRefund["status"] = "succeeded";
  private failures = new Map<Method, number>();
  private nextRefund = 0;

  /** The next `times` calls of `method` fail with a Stripe 500. */
  fail(method: Method, times = 1) {
    this.failures.set(method, times);
  }

  /** Simulated time each call of a method takes, applied through `advance`. */
  readonly delays = new Map<Method, number>();
  /** A per-call delay, by method and arguments, that overrides `delays` when it returns a number. */
  delayOf: (method: Method, args: unknown[]) => number | undefined = () => undefined;
  /** Moves the test's clock forward; a test that sets delays wires this to the clock `clock` reads. */
  advance: (ms: number) => void = () => {};
  /** The deadline of the bounded() client the current call came through. */
  private deadline: number | null = null;

  /**
   * The same Stripe behind a request deadline, like StripeHttpClient.bounded: a call whose delay would pass the
   * deadline advances the clock to it and fails as a network error (status 0), as the real client's timeout does.
   */
  bounded(budgetMs: number): StripeClient {
    const deadline = this.clock() + budgetMs;
    return new Proxy(this, {
      get: (target, prop, receiver) => {
        const v = Reflect.get(target, prop, receiver);
        if (typeof v !== "function" || prop === "bounded") return v;
        // Every call records itself in enter() before its first await, so the field is read while it is set.
        return (...args: unknown[]) => {
          target.deadline = deadline;
          try {
            return (v as (...a: unknown[]) => unknown).apply(target, args);
          } finally {
            target.deadline = null;
          }
        };
      },
    });
  }

  private enter(method: Method, args: unknown[]) {
    this.calls.push({ method, args });
    const delay = this.delayOf(method, args) ?? this.delays.get(method) ?? 0;
    if (this.deadline !== null && this.clock() + delay > this.deadline) {
      this.advance(Math.max(0, this.deadline - this.clock()));
      throw new StripeError(0, null, `fake stripe: ${method}: timed out at the request deadline`, true);
    }
    if (delay) this.advance(delay);
    const n = this.failures.get(method) ?? 0;
    if (n > 0) {
      this.failures.set(method, n - 1);
      throw new StripeError(500, "api_error", `fake stripe: ${method} failed`);
    }
  }

  count(method: Method) {
    return this.calls.filter((c) => c.method === method).length;
  }

  // --- arranging ---------------------------------------------------------------------------------------------

  addSubscription(s: {
    id: string;
    status: string;
    team?: string;
    attemptId?: string;
    lookupKey?: string | null;
    periodEnd?: number;
    customer?: string;
    latestInvoice?: string | null;
  }) {
    const metadata: Metadata = {};
    if (s.team) metadata.team = s.team;
    if (s.attemptId) metadata.attempt_id = s.attemptId;
    this.subscriptions.set(s.id, {
      id: s.id,
      status: s.status,
      metadata,
      customer: s.customer ?? "cus_acme",
      items: {
        data: [
          {
            // infra/account/stripe.tf names the plan in every price's metadata, as here.
            price: {
              id: "price_pro",
              lookup_key: s.lookupKey === undefined ? "lookout_pro_monthly" : s.lookupKey,
              metadata: { lookout_plan: "pro" },
            },
            current_period_end: s.periodEnd ?? 1767808800,
          },
        ],
      },
      latest_invoice: s.latestInvoice ?? null,
    });
  }

  addSession(s: Partial<StripeCheckoutSession> & { id: string }) {
    this.sessions.set(s.id, {
      status: "complete",
      payment_status: "paid",
      subscription: null,
      invoice: null,
      customer: "cus_acme",
      metadata: {},
      customer_details: { email: "payer@example.com" },
      url: `https://checkout.stripe.com/c/pay/${s.id}`,
      expires_at: 1765134000,
      ...s,
    });
  }

  /**
   * An invoice paid by `paymentIntentId`, in the pinned version's shape (the PaymentIntent is under payments). It is
   * a subscription's first invoice unless `billingReason` says otherwise (subscription_cycle for a renewal).
   */
  addInvoice(id: string, paymentIntentId: string | null, amount: number, billingReason = "subscription_create") {
    this.invoices.set(id, {
      id,
      amount_paid: amount,
      billing_reason: billingReason,
      payments: {
        data: paymentIntentId
          ? [
              {
                status: "paid",
                amount_paid: amount,
                payment: { type: "payment_intent", payment_intent: paymentIntentId },
              },
            ]
          : [],
      },
    });
  }

  addRefund(r: Omit<StripeRefund, "metadata"> & { metadata?: Metadata }) {
    this.refunds.set(r.id, { metadata: {}, ...r });
  }

  setRefundStatus(id: string, status: StripeRefund["status"]) {
    const r = this.refunds.get(id);
    if (!r) throw new Error(`no refund ${id}`);
    r.status = status;
  }

  // --- StripeClient ------------------------------------------------------------------------------------------

  async getSubscription(id: string) {
    this.enter("getSubscription", [id]);
    const s = this.subscriptions.get(id);
    return s ? structuredClone(s) : null;
  }

  async listSubscriptions(customer: string) {
    this.enter("listSubscriptions", [customer]);
    return [...this.subscriptions.values()].filter((s) => s.customer === customer).map((s) => structuredClone(s));
  }

  async cancelSubscription(id: string) {
    this.enter("cancelSubscription", [id]);
    const s = this.subscriptions.get(id);
    if (!s) throw new StripeError(404, "resource_missing", `No such subscription: '${id}'`);
    s.status = "canceled";
  }

  async sessionForSubscription(subscriptionId: string) {
    this.enter("sessionForSubscription", [subscriptionId]);
    const s = [...this.sessions.values()].find((x) => x.subscription === subscriptionId);
    return s ? structuredClone(s) : null;
  }

  async getSession(id: string) {
    this.enter("getSession", [id]);
    const s = this.sessions.get(id);
    return s ? structuredClone(s) : null;
  }

  async expireSession(id: string) {
    this.enter("expireSession", [id]);
    const s = this.sessions.get(id);
    if (!s) throw new StripeError(404, "resource_missing", `No such checkout.session: '${id}'`);
    if (s.status !== "open")
      throw new StripeError(
        400,
        "checkout_session_not_open",
        "Only Checkout Sessions with a status of open can be expired",
      );
    s.status = "expired";
  }

  async listSessions(customer: string, createdGte: number) {
    this.enter("listSessions", [customer, createdGte]);
    return [...this.sessions.values()].filter((s) => s.customer === customer).map((s) => structuredClone(s));
  }

  async getInvoice(id: string) {
    this.enter("getInvoice", [id]);
    const i = this.invoices.get(id);
    return i ? structuredClone(i) : null;
  }

  async listRefunds(paymentIntentId: string) {
    this.enter("listRefunds", [paymentIntentId]);
    return [...this.refunds.values()]
      .filter((r) => r.payment_intent === paymentIntentId)
      .map((r) => structuredClone(r));
  }

  /**
   * Idempotency keys whose first answer was a 500 that Stripe cached: every call under one gets the same 500, and makes
   * nothing, until the test removes it (Stripe answers it, or prunes the key after at least 24 hours).
   */
  readonly cachedRefundErrors = new Set<string>();
  private refundsThenFail = 0;

  /** The next `times` refunds are made, then answered with a 500: an ambiguous answer to a refund that happened. */
  refundThenFail(times = 1) {
    this.refundsThenFail = times;
  }

  async createRefund(params: { paymentIntentId: string; amount: number; metadata: Metadata }, idempotencyKey: string) {
    this.enter("createRefund", [params, idempotencyKey]);
    if (this.cachedRefundErrors.has(idempotencyKey))
      throw new StripeError(500, "api_error", `fake stripe: createRefund: the cached answer for ${idempotencyKey}`);
    const known = this.refundKeys.get(idempotencyKey);
    if (known) return structuredClone(this.refunds.get(known)!);
    const id = `re_fake_${this.nextRefund++}`;
    const refund: StripeRefund = {
      id,
      amount: params.amount,
      status: this.newRefundStatus,
      payment_intent: params.paymentIntentId,
      metadata: { ...params.metadata },
    };
    this.refunds.set(id, refund);
    this.refundKeys.set(idempotencyKey, id);
    if (this.refundsThenFail > 0) {
      this.refundsThenFail--;
      throw new StripeError(500, "api_error", "fake stripe: createRefund failed after making the refund");
    }
    return structuredClone(refund);
  }

  // --- the upgrade routes ------------------------------------------------------------------------------------
  // Stripe's idempotency layer for the keyed calls: the same key and parameters replay the first result; the same
  // key with other parameters is refused.

  readonly customers = new Map<string, { team: string; email?: string }>();
  /**
   * Active prices by lookup_key. The amount is the one GET /plans states. Delete one to model a plan with no active price; set one with no unit_amount or no recurring interval
   * to model a tiered or a one-time price.
   */
  readonly prices = new Map<string, StripePrice>([
    [
      "lookout_pro_monthly",
      { id: "price_pro", unit_amount: 9900, currency: "usd", recurring: { interval: "month", interval_count: 1 } },
    ],
  ]);
  /** The marked Billing Portal configurations Stripe holds: one, as infra/account/stripe.tf creates it. */
  portalConfigurationIds: string[] = ["bpc_lookout"];
  readonly sessionParams = new Map<string, Record<string, string>>();
  private readonly keyed = new Map<string, { params: string; result: unknown }>();
  private readonly refusals = new Map<Method, number>();
  private readonly lost = new Map<Method, number>();
  private nextObject = 0;
  /** Epoch ms, for a created session's expires_at when the parameters name none. */
  clock: () => number = Date.now;

  /** The next `times` calls of `method` are refused with a 400, which is not worth retrying. */
  refuse(method: Method, times = 1) {
    this.refusals.set(method, times);
  }

  /** The next `times` calls of `method` take effect in Stripe, then the response is lost (a network error). */
  loseResponse(method: Method, times = 1) {
    this.lost.set(method, times);
  }

  /** A person pays the session: Stripe completes it and creates its subscription. */
  /**
   * Pays the session as a person on Checkout would: it completes, paid, and its subscription (active, on the pro
   * price, carrying the session's metadata as subscription_data does) and first invoice exist.
   */
  pay(sessionId: string) {
    const s = this.sessions.get(sessionId)!;
    const n = ++this.nextObject;
    const subscription = `sub_${n}`;
    const invoice = `in_${n}`;
    Object.assign(s, { status: "complete", payment_status: "paid", subscription, invoice, url: null });
    this.addSubscription({
      id: subscription,
      status: "active",
      team: s.metadata.team,
      attemptId: s.metadata.attempt_id,
      customer: s.customer ?? undefined,
      latestInvoice: invoice,
    });
    this.addInvoice(invoice, `pi_${n}`, 4900);
  }

  private take(map: Map<Method, number>, method: Method): boolean {
    const n = map.get(method) ?? 0;
    if (n > 0) map.set(method, n - 1);
    return n > 0;
  }

  private async upgradeCall<T>(method: Method, args: unknown[], effect: () => T): Promise<T> {
    this.enter(method, args);
    if (this.take(this.refusals, method))
      throw new StripeError(400, "parameter_invalid", `fake stripe: ${method} refused`);
    const result = effect();
    if (this.take(this.lost, method)) throw new StripeError(0, null, `fake stripe: ${method}: socket hang up`);
    return structuredClone(result);
  }

  private idempotent<T>(key: string, params: unknown, effect: () => T): T {
    const p = JSON.stringify(params);
    const seen = this.keyed.get(key);
    if (seen && seen.params !== p)
      throw new StripeError(
        400,
        "idempotency_error",
        "Keys for idempotent requests can only be used with the same parameters",
      );
    if (seen) return seen.result as T;
    const result = effect();
    this.keyed.set(key, { params: p, result: structuredClone(result) });
    return result;
  }

  async createCustomer(team: string, idempotencyKey: string, email?: string) {
    const args = email === undefined ? [team, idempotencyKey] : [team, idempotencyKey, email];
    return this.upgradeCall("createCustomer", args, () =>
      this.idempotent(idempotencyKey, { team, email }, () => {
        const id = `cus_${++this.nextObject}`;
        this.customers.set(id, email === undefined ? { team } : { team, email });
        return id;
      }),
    );
  }

  async priceForLookupKey(lookupKey: string) {
    return this.upgradeCall("priceForLookupKey", [lookupKey], () => this.prices.get(lookupKey) ?? null);
  }

  async createSession(params: Record<string, string>, idempotencyKey: string) {
    return this.upgradeCall("createSession", [params, idempotencyKey], () =>
      this.idempotent(idempotencyKey, params, () => {
        // Stripe refuses subscription-mode Checkout without a recurring price; no session is created.
        const price = [...this.prices.values()].find((p) => p.id === params["line_items[0][price]"]);
        if (params.mode === "subscription" && price && !price.recurring)
          throw new StripeError(
            400,
            "parameter_invalid",
            "fake stripe: You must provide at least one recurring price in `subscription` mode",
          );
        const id = `cs_test_${++this.nextObject}`;
        const metadata: Metadata = {};
        for (const [k, v] of Object.entries(params)) {
          const m = /^metadata\[(\w+)\]$/.exec(k);
          if (m) metadata[m[1]] = v;
        }
        this.addSession({
          id,
          status: "open",
          payment_status: "unpaid",
          customer: params.customer,
          metadata,
          expires_at: Number(params.expires_at ?? Math.floor(this.clock() / 1000) + 3600),
        });
        this.sessionParams.set(id, { ...params });
        return structuredClone(this.sessions.get(id)!);
      }),
    );
  }

  async portalConfigurations() {
    return this.upgradeCall("portalConfigurations", [], () => [...this.portalConfigurationIds]);
  }

  async createPortalSession(customer: string, returnUrl: string, configuration: string) {
    return this.upgradeCall("createPortalSession", [customer, returnUrl, configuration], () => {
      if (!this.customers.has(customer))
        throw new StripeError(404, "resource_missing", `No such customer: '${customer}'`);
      if (!this.portalConfigurationIds.includes(configuration))
        throw new StripeError(400, "resource_missing", `No such configuration: '${configuration}'`);
      return `https://billing.stripe.com/p/session/test_${++this.nextObject}`;
    });
  }
}
