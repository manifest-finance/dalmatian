// The Stripe calls the billing code makes (every Stripe call lives in this module, over fetch with a
// pinned Stripe-Version, no SDK). `StripeClient` is the seam: StripeHttpClient talks to Stripe, and the tests use an
// in-memory fake (test/support/fake-stripe.ts) that returns the same object shapes.
//
// Only the fields the billing code reads are typed. The shapes are those of the pinned API version: in it a
// subscription's period end is on its items, and an invoice's PaymentIntent is in its `payments` list.

/** Every request sends this, so object shapes do not change under us when the account's default version moves. */
export const STRIPE_API_VERSION = "2025-03-31.basil";
export const STRIPE_API_URL = "https://api.stripe.com";

export type Metadata = Record<string, string>;

/**
 * The Stripe mode a deployment runs in (LOOKOUT_STRIPE_MODE, set by infra/ from stripe_mode). Test and live are
 * separate Stripe accounts with their own keys, signing secrets and objects (docs/self-hosting.md).
 */
export type StripeMode = "test" | "live";

/** LOOKOUT_STRIPE_MODE: null when unset (local runs, tests), otherwise exactly "test" or "live". */
export function stripeModeFrom(value: string | undefined): StripeMode | null {
  if (value === undefined || value === "") return null;
  if (value === "test" || value === "live") return value;
  throw new Error('LOOKOUT_STRIPE_MODE must be "test" or "live"');
}

/**
 * The API key from `read`, refused unless it is a key of `mode` (rk_<mode>_ or sk_<mode>_), so a deployment never
 * calls one Stripe account with the other's key. Wrap it in lazy(): a refused key is not kept, and the next use
 * reads the parameter again. The error never contains the key.
 */
export function keyOfMode(mode: StripeMode | null, read: () => Promise<string>): () => Promise<string> {
  if (mode === null) return read;
  return async () => {
    const key = await read();
    if (!key.startsWith(`rk_${mode}_`) && !key.startsWith(`sk_${mode}_`))
      throw new Error(`the Stripe API key is not a ${mode}-mode key (LOOKOUT_STRIPE_MODE=${mode})`);
    return key;
  };
}

export interface StripeSubscription {
  id: string;
  status: string;
  metadata: Metadata;
  customer: string;
  items: {
    data: {
      /** metadata.lookout_plan names the plan on every price infra/account/stripe.tf creates. */
      price: { id: string; lookup_key: string | null; metadata?: Metadata };
      current_period_end?: number | null;
    }[];
  };
  latest_invoice: string | null;
  /**
   * A scheduled cancellation: Stripe keeps the subscription `active` until then. The Billing Portal cancels at the
   * period end, which sets cancel_at_period_end; a cancellation at a set time sets cancel_at. Resuming clears both.
   */
  cancel_at?: number | null;
  cancel_at_period_end?: boolean | null;
}

export interface StripeCheckoutSession {
  id: string;
  status: "open" | "complete" | "expired";
  payment_status: "paid" | "unpaid" | "no_payment_required";
  subscription: string | null;
  invoice: string | null;
  customer: string | null;
  metadata: Metadata;
  customer_details: { email: string | null } | null;
  url: string | null;
  expires_at: number;
}

/** An error type or code from Stripe's body, kept only when it has the shape of one of Stripe's identifiers. */
const stripeIdentifier = (v: unknown): string | null =>
  typeof v === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(v) ? v : null;

export interface StripeInvoice {
  id: string;
  amount_paid: number;
  /** subscription_create for a subscription's first invoice; subscription_cycle for a renewal. */
  billing_reason?: string | null;
  payments?: {
    data: { status: string; amount_paid: number | null; payment: { type: string; payment_intent?: string | null } }[];
  };
}

/** An active Price as GET /v1/prices returns it: the id Checkout needs, and the amount GET /v1/plans shows. */
export interface StripePrice {
  id: string;
  /** Null when the price has no flat amount, such as a tiered or decimal-only price. */
  unit_amount: number | null;
  currency: string;
  /** Null for a one-time price. */
  recurring: { interval: string; interval_count: number } | null;
}

export interface StripeRefund {
  id: string;
  amount: number;
  status: "pending" | "requires_action" | "succeeded" | "failed" | "canceled";
  payment_intent: string | null;
  metadata: Metadata;
}

export interface StripeClient {
  /** Null when Stripe has no such subscription. */
  getSubscription(id: string): Promise<StripeSubscription | null>;
  /** Every subscription of the Customer, whatever its status. Throws rather than answer from part of the list. */
  listSubscriptions(customer: string): Promise<StripeSubscription[]>;
  /** DELETE /v1/subscriptions/{id}: cancels immediately, with no refund. */
  cancelSubscription(id: string): Promise<void>;
  /** The Checkout Session that created the subscription, or null when none did. */
  sessionForSubscription(subscriptionId: string): Promise<StripeCheckoutSession | null>;
  /** Null when Stripe has no such session. */
  getSession(id: string): Promise<StripeCheckoutSession | null>;
  /** POST /v1/checkout/sessions/{id}/expire. Stripe refuses it unless the session is open. */
  expireSession(id: string): Promise<void>;
  /** The Customer's sessions created at or after `createdGte` (epoch seconds), for reservation recovery. */
  listSessions(customer: string, createdGte: number): Promise<StripeCheckoutSession[]>;
  /** The invoice with its payments expanded; null when Stripe has no such invoice. */
  getInvoice(id: string): Promise<StripeInvoice | null>;
  /** Every refund of the PaymentIntent. */
  listRefunds(paymentIntentId: string): Promise<StripeRefund[]>;
  createRefund(
    params: { paymentIntentId: string; amount: number; metadata: Metadata },
    idempotencyKey: string,
  ): Promise<StripeRefund>;
  // The upgrade routes (src/billing/upgrade.ts).
  /**
   * POST /v1/customers with metadata.team, and `email` when given, under the idempotency key. Returns the Customer's
   * id.
   */
  createCustomer(team: string, idempotencyKey: string, email?: string): Promise<string>;
  /** The active price with this lookup_key, or null when there is none. */
  priceForLookupKey(lookupKey: string): Promise<StripePrice | null>;
  /** POST /v1/checkout/sessions from already form-shaped parameters (`a[b][c]` keys), under the idempotency key. */
  createSession(params: Record<string, string>, idempotencyKey: string): Promise<StripeCheckoutSession>;
  /**
   * The ids of every active Billing Portal configuration marked PORTAL_CONFIGURATION_METADATA, the account's default
   * included when it carries the marker, from a scan of the whole list. The caller uses one only when there is exactly
   * one. An unmarked configuration, the Dashboard-edited default included, is never returned. Throws when the scan
   * cannot finish, so a match beyond it can neither be missed nor hide a second one.
   */
  portalConfigurations(): Promise<string[]>;
  /** POST /v1/billing_portal/sessions under the given configuration. Returns the portal URL. */
  createPortalSession(customer: string, returnUrl: string, configuration: string): Promise<string>;
  /**
   * The same client with a request-wide budget: every call through it times out by `budgetMs` from now, and one
   * made after the budget is spent fails at once as a network error (status 0), so a route can never outlive its
   * Lambda waiting on Stripe.
   */
  bounded(budgetMs: number): StripeClient;
}

/**
 * The metadata that marks the Billing Portal configuration the API opens. infra/account/stripe.tf
 * (stripe_billing_portal_configuration.api) sets it; the API finds the configuration by it, as it finds a price by
 * lookup_key, so no configuration id is configured anywhere.
 */
export const PORTAL_CONFIGURATION_METADATA = { key: "lookout_portal", value: "api" } as const;

/** Pages of 100 portalConfigurations reads before it gives up; an account holds a handful of configurations. */
export const PORTAL_CONFIGURATION_MAX_PAGES = 10;

/**
 * Whether the same request, with the same idempotency key, may succeed if sent again: a network error, a 409
 * (another request holds the key), a 429 or a 5xx. Stripe then replays the first response if there was one.
 */
export const isRetryable = (e: unknown): boolean =>
  e instanceof StripeError && (e.status === 0 || e.status === 409 || e.status === 429 || e.status >= 500);

/** A Stripe call that failed: a non-2xx answer or a network error. `status` is 0 for a network error. */
export class StripeError extends Error {
  /**
   * `timedOut`: the client gave up at its own deadline (its abort timer fired, or no time was left to start the
   * call). A transport failure while the timer was still running, such as a dropped socket, is status 0 too, but
   * not timed out.
   */
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
    readonly timedOut = false,
  ) {
    super(message);
  }
}

/** Form-encodes nested parameters the way Stripe expects: `metadata[cleanup]=sub_…`, `expand[0]=…`. */
export function formEncode(params: Record<string, unknown>, prefix = ""): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) {
      v.forEach((x, i) =>
        typeof x === "object" && x !== null
          ? out.push(...formEncode(x as Record<string, unknown>, `${key}[${i}]`))
          : out.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(String(x))}`),
      );
    } else if (typeof v === "object") {
      out.push(...formEncode(v as Record<string, unknown>, key));
    } else {
      out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
    }
  }
  return out;
}

export interface StripeHttpOptions {
  apiKey: () => Promise<string>;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Per-request timeout. The API Lambda times out at 29 s, and a webhook answer should come well before that. */
  timeoutMs?: number;
  /** Epoch ms, for a bounded client's deadline. */
  now?: () => number;
}

/** `p`, or a rejection as soon as `signal` aborts. The work behind `p` carries on; only the wait for it ends. */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason as Error);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason as Error);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e as Error);
      },
    );
  });
}

export class StripeHttpClient implements StripeClient {
  private readonly baseUrl: string;
  private readonly fetch: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  /** `deadline`: epoch ms after which no call is made; set through bounded(). */
  constructor(
    private readonly opts: StripeHttpOptions,
    private readonly deadline: number | null = null,
  ) {
    this.baseUrl = (opts.baseUrl ?? STRIPE_API_URL).replace(/\/+$/, "");
    this.fetch = opts.fetch ?? globalThis.fetch;
    this.timeoutMs = opts.timeoutMs ?? 8000;
    this.now = opts.now ?? Date.now;
  }

  bounded(budgetMs: number): StripeHttpClient {
    const deadline = this.now() + budgetMs;
    return new StripeHttpClient(this.opts, this.deadline === null ? deadline : Math.min(this.deadline, deadline));
  }

  private async call<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    params: Record<string, unknown> = {},
    idempotencyKey?: string,
  ): Promise<T> {
    const encoded = formEncode(params).join("&");
    const url = this.baseUrl + path + (method === "POST" || !encoded ? "" : `?${encoded}`);
    // One signal covers the whole call, from loading the key to the end of the body, so a slow first read of the key
    // from SSM spends the same budget as the request itself.
    const timeoutMs = this.deadline === null ? this.timeoutMs : Math.min(this.timeoutMs, this.deadline - this.now());
    if (timeoutMs <= 0)
      throw new StripeError(0, null, `stripe ${method} ${path}: the request's time budget is spent`, true);
    const signal = AbortSignal.timeout(timeoutMs);
    let apiKey: string;
    try {
      apiKey = await untilAborted(this.opts.apiKey(), signal);
    } catch (e) {
      // A key read that fails on its own (a missing parameter) keeps its error; only running out of time is transport.
      if (!signal.aborted) throw e;
      throw new StripeError(0, null, `stripe ${method} ${path}: timed out loading the API key`, true);
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${apiKey}`,
      "stripe-version": STRIPE_API_VERSION,
    };
    if (method === "POST") headers["content-type"] = "application/x-www-form-urlencoded";
    if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
    // Everything up to the end of the body is transport: a socket dropped or the timeout firing while the body is
    // read is as much a network error as one before the headers, and Stripe may already have acted on the call, so
    // it must reach the caller as a retryable StripeError (status 0) rather than a plain TypeError.
    let res: Response;
    let text: string;
    try {
      res = await this.fetch(url, {
        method,
        headers,
        body: method === "POST" ? encoded : undefined,
        signal,
      });
      text = await res.text();
    } catch (e) {
      // Only this call's own timer marks it timed out; an error while the signal is live is a network failure.
      throw new StripeError(0, null, `stripe ${method} ${path}: ${(e as Error).message}`, signal.aborted);
    }
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!res.ok) {
      const err = (body as { error?: { code?: unknown; type?: unknown } } | null)?.error;
      // Stripe's error text is never copied: an authentication or permission error can describe the key it was sent
      // (a masked fragment of it), and this message reaches logs and the cleanup row's last_error. Only the status,
      // the error's type and code (Stripe's own identifiers, checked to look like one) and the request ID, which
      // Stripe's support can look up, are kept.
      const code = stripeIdentifier(err?.code);
      const type = stripeIdentifier(err?.type);
      const requestId = res.headers.get("request-id");
      const parts = [
        String(res.status),
        type,
        code,
        requestId && /^req_[A-Za-z0-9]{1,64}$/.test(requestId) ? requestId : null,
      ];
      throw new StripeError(res.status, code, `stripe ${method} ${path}: ${parts.filter((p) => p !== null).join(" ")}`);
    }
    return body as T;
  }

  /** A retrieve that answers null for an object Stripe does not have. */
  private async find<T>(path: string, params: Record<string, unknown> = {}): Promise<T | null> {
    try {
      return await this.call<T>("GET", path, params);
    } catch (e) {
      if (e instanceof StripeError && e.status === 404) return null;
      throw e;
    }
  }

  getSubscription(id: string) {
    return this.find<StripeSubscription>(`/v1/subscriptions/${encodeURIComponent(id)}`);
  }

  async listSubscriptions(customer: string): Promise<StripeSubscription[]> {
    const out: StripeSubscription[] = [];
    let after: string | undefined;
    for (let page = 0; page < 10; page++) {
      const list = await this.call<{ data: StripeSubscription[]; has_more: boolean }>("GET", "/v1/subscriptions", {
        customer,
        // Without it Stripe leaves the canceled ones out; the caller decides which count as ended.
        status: "all",
        limit: 100,
        starting_after: after,
      });
      out.push(...list.data);
      if (!list.has_more) return out;
      if (list.data.length === 0) break;
      after = list.data[list.data.length - 1].id;
    }
    // A partial list could hide a subscription that still bills.
    throw new StripeError(0, null, `stripe GET /v1/subscriptions: the list for ${customer} did not end`);
  }

  async cancelSubscription(id: string): Promise<void> {
    await this.call("DELETE", `/v1/subscriptions/${encodeURIComponent(id)}`);
  }

  async sessionForSubscription(subscriptionId: string): Promise<StripeCheckoutSession | null> {
    const list = await this.call<{ data: StripeCheckoutSession[] }>("GET", "/v1/checkout/sessions", {
      subscription: subscriptionId,
      limit: 1,
    });
    return list.data[0] ?? null;
  }

  getSession(id: string) {
    return this.find<StripeCheckoutSession>(`/v1/checkout/sessions/${encodeURIComponent(id)}`);
  }

  async expireSession(id: string): Promise<void> {
    await this.call("POST", `/v1/checkout/sessions/${encodeURIComponent(id)}/expire`);
  }

  async listSessions(customer: string, createdGte: number): Promise<StripeCheckoutSession[]> {
    const out: StripeCheckoutSession[] = [];
    let after: string | undefined;
    // A team makes at most a few attempts an hour, so this is one page in practice; the bound stops a runaway loop.
    for (let page = 0; page < 10; page++) {
      const list = await this.call<{ data: StripeCheckoutSession[]; has_more: boolean }>(
        "GET",
        "/v1/checkout/sessions",
        { customer, created: { gte: createdGte }, limit: 100, starting_after: after },
      );
      out.push(...list.data);
      if (!list.has_more || list.data.length === 0) break;
      after = list.data[list.data.length - 1].id;
    }
    return out;
  }

  getInvoice(id: string) {
    return this.find<StripeInvoice>(`/v1/invoices/${encodeURIComponent(id)}`, { expand: ["payments"] });
  }

  async listRefunds(paymentIntentId: string): Promise<StripeRefund[]> {
    const out: StripeRefund[] = [];
    let after: string | undefined;
    for (let page = 0; page < 10; page++) {
      const list = await this.call<{ data: StripeRefund[]; has_more: boolean }>("GET", "/v1/refunds", {
        payment_intent: paymentIntentId,
        limit: 100,
        starting_after: after,
      });
      out.push(...list.data);
      if (!list.has_more || list.data.length === 0) return out;
      after = list.data[list.data.length - 1].id;
    }
    // Refusing to answer from a partial list keeps a refund from being created against an unknown total.
    throw new StripeError(0, null, `stripe GET /v1/refunds: more than 1000 refunds for ${paymentIntentId}`);
  }

  createRefund(
    params: { paymentIntentId: string; amount: number; metadata: Metadata },
    idempotencyKey: string,
  ): Promise<StripeRefund> {
    return this.call<StripeRefund>(
      "POST",
      "/v1/refunds",
      { payment_intent: params.paymentIntentId, amount: params.amount, metadata: params.metadata },
      idempotencyKey,
    );
  }

  async createCustomer(team: string, idempotencyKey: string, email?: string): Promise<string> {
    const params = email === undefined ? { metadata: { team } } : { email, metadata: { team } };
    return (await this.call<{ id: string }>("POST", "/v1/customers", params, idempotencyKey)).id;
  }

  async priceForLookupKey(lookupKey: string): Promise<StripePrice | null> {
    const list = await this.call<{ data: StripePrice[] }>("GET", "/v1/prices", {
      lookup_keys: [lookupKey],
      active: true,
      limit: 1,
    });
    const p = list.data[0];
    if (!p) return null;
    // Only the typed fields, so nothing else Stripe returns about the price travels further.
    return {
      id: p.id,
      unit_amount: p.unit_amount ?? null,
      currency: p.currency,
      recurring: p.recurring ? { interval: p.recurring.interval, interval_count: p.recurring.interval_count } : null,
    };
  }

  createSession(params: Record<string, string>, idempotencyKey: string): Promise<StripeCheckoutSession> {
    return this.call<StripeCheckoutSession>("POST", "/v1/checkout/sessions", params, idempotencyKey);
  }

  async portalConfigurations(): Promise<string[]> {
    // Every page, so a match past the first page is found and a second match anywhere is seen. The calls share the
    // client's budget like any other; a scan that cannot finish throws rather than answer from part of the list.
    // The marker alone decides, whether or not the configuration is the account's default: the first configuration
    // an account has becomes its default, which is how a Stripe-managed one can come to be it.
    const { key, value } = PORTAL_CONFIGURATION_METADATA;
    const matches: string[] = [];
    let startingAfter: string | undefined;
    for (let page = 0; page < PORTAL_CONFIGURATION_MAX_PAGES; page++) {
      const list = await this.call<{
        data: { id: string; active: boolean; is_default?: boolean; metadata: Metadata | null }[];
        has_more: boolean;
      }>("GET", "/v1/billing_portal/configurations", {
        active: true,
        limit: 100,
        starting_after: startingAfter,
      });
      for (const c of list.data) {
        if (c.active && c.metadata?.[key] === value) matches.push(c.id);
      }
      const last = list.data.at(-1);
      if (!list.has_more) return matches;
      if (!last) break;
      startingAfter = last.id;
    }
    throw new Error(
      `billing portal: the configuration list did not end within ${PORTAL_CONFIGURATION_MAX_PAGES} pages`,
    );
  }

  async createPortalSession(customer: string, returnUrl: string, configuration: string): Promise<string> {
    return (
      await this.call<{ url: string }>("POST", "/v1/billing_portal/sessions", {
        customer,
        return_url: returnUrl,
        configuration,
      })
    ).url;
  }
}
