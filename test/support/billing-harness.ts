// The Stripe billing tests' shared harness: a webhook over a fake Stripe (test/support/fake-stripe.ts) and each
// BillingStore, in memory and against DynamoDB Local when DYNAMODB_ENDPOINT is set, with the fixtures' paid checkout
// and the duplicate race arranged. Used by test/billing/webhook.test.ts and test/billing/sweeper.test.ts.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { stripeSignatureHeader } from "../../src/billing/signature.js";
import type { StripeClient, StripeMode } from "../../src/billing/stripe.js";
import { createStripeWebhook, type StripeWebhook } from "../../src/billing/webhook.js";
import type { AttemptState } from "../../src/domain/billing.js";
import type { Logger } from "../../src/log.js";
import { createTables } from "../../src/store/dynamo-tables.js";
import { DynamoStores, documentClient } from "../../src/store/dynamo.js";
import { MemoryStores } from "../../src/store/memory.js";
import type { BillingStore, Stores } from "../../src/store/types.js";
import { FakeStripe } from "./fake-stripe.js";

export const SECRET = "whsec_test_webhook_secret";
export const T0 = Date.parse("2026-12-07T18:00:00Z");
export const A = "upg_0123456789abcdef01234567"; // the attempt in the fixtures
export const A1 = "upg_1111111111111111aaaaaaaa";
export const MISSING = "upg_9999999999999999zzzzzzzz"; // an attempt id with no row

export const fixture = (name: string) => readFileSync(`test/fixtures/stripe/events/${name}.json`);
export const event = (type: string, object: Record<string, unknown>, id = `evt_${type.replace(/\W/g, "_")}`) =>
  Buffer.from(JSON.stringify({ id, object: "event", type, data: { object } }));
export const subEvent = (type: string, sub: string, metadata: Record<string, string>) =>
  event(type, { id: sub, object: "subscription", metadata });

export const endpoint = process.env.DYNAMODB_ENDPOINT;
export const clientConfig = {
  endpoint,
  region: "us-east-2",
  credentials: { accessKeyId: "local", secretAccessKey: "local" },
};

export interface Backend {
  name: string;
  /** Fresh, empty stores for one test. */
  stores(): Promise<Stores>;
}
export const BACKENDS: Backend[] = [
  { name: "memory", stores: async () => new MemoryStores() },
  {
    name: "DynamoDB Local",
    async stores() {
      const suffix = randomBytes(4).toString("hex");
      const tables = { teams: `teams-${suffix}`, plans: `plans-${suffix}`, alerts: `alerts-${suffix}` };
      await createTables(new DynamoDBClient(clientConfig), tables);
      return new DynamoStores(documentClient(clientConfig), tables);
    },
  },
];
/** The backend the running suite uses; set by its before hook through useBackend. */
let backend: Backend = BACKENDS[0];
export const useBackend = (b: Backend) => {
  backend = b;
};
export const currentBackend = () => backend;

export interface Harness {
  stores: Stores;
  store: BillingStore;
  stripe: FakeStripe;
  logs: { level: string; msg: string; fields: Record<string, unknown> }[];
  clock: { now: number };
  handle: StripeWebhook;
  /** Serves later deliveries' Stripe calls from `client` instead of the fake (null: the fake again). */
  useStripe(client: StripeClient | null): void;
  /** Signs `body` as Stripe would at the current clock (or at `at`, epoch ms) and delivers it. */
  send(body: Buffer, at?: number): ReturnType<StripeWebhook>;
  team(): Promise<{ plan: string; limit: number | null }>;
  attempt(id: string): Promise<AttemptState | undefined>;
  pending(id: string, sessionId: string): Promise<void>;
}

export async function harness(
  opts: { store?: (s: BillingStore) => BillingStore; mode?: StripeMode } = {},
): Promise<Harness> {
  const stores = await backend.stores();
  await stores.teams.putTeam({ slug: "acme", name: "Acme Corp", plan: "starter", limit: 10 });
  const store = opts.store ? opts.store(stores.billing) : stores.billing;
  const stripe = new FakeStripe();
  const logs: Harness["logs"] = [];
  const logger: Logger = {
    info: (msg, fields = {}) => logs.push({ level: "info", msg, fields }),
    error: (msg, fields = {}) => logs.push({ level: "error", msg, fields }),
  };
  const clock = { now: T0 };
  let override: StripeClient | null = null;
  const handle = createStripeWebhook({
    store,
    stripe: async () => override ?? stripe,
    secret: async () => SECRET,
    ...(opts.mode ? { mode: opts.mode } : {}),
    logger,
    now: () => clock.now,
  });
  const h: Harness = {
    stores,
    store,
    stripe,
    logs,
    clock,
    handle,
    useStripe: (client) => {
      override = client;
    },
    send: (body, at = clock.now) => handle(body, stripeSignatureHeader(body, SECRET, Math.floor(at / 1000))),
    team: async () => (await stores.billing.syncState("acme")).team!,
    attempt: async (id) => (await stores.billing.getAttempt("acme", id))?.state,
    pending: async (id, sessionId) => {
      const v = (await stores.billing.get("acme")).version;
      const reserved = await stores.billing.reserve(
        { id, team: "acme", plan: "pro", request: {}, reservedAt: clock.now, createdBy: "user:user_1" },
        v,
      );
      assert.equal(reserved, "reserved");
      const r = await stores.billing.transitionAttempt(
        "acme",
        id,
        "reserving",
        "pending",
        { sessionId, url: `https://checkout.stripe.com/c/pay/${sessionId}`, expiresAt: clock.now + 3600_000 },
        clock.now,
      );
      assert.ok(r.ok);
    },
  };
  return h;
}

/** The fixtures' paid checkout: attempt A pending on cs_test_a1, whose subscription sub_a1 is active. */
export async function arrangePaidCheckout(h: Harness) {
  await h.pending(A, "cs_test_a1");
  h.stripe.addSession({
    id: "cs_test_a1",
    subscription: "sub_a1",
    invoice: "in_a1",
    metadata: { team: "acme", attempt_id: A },
  });
  h.stripe.addSubscription({ id: "sub_a1", status: "active", team: "acme", attemptId: A, latestInvoice: "in_a1" });
  h.stripe.addInvoice("in_a1", "pi_a1", 4900);
}

/**
 * The ADR's race between two links, ending in a duplicate: attempt A1 is pending on cs_1 when another paid
 * subscription, sub_own, takes the team over. The takeover's follow-up expires cs_1, but cs_1 was paid first
 * (sub_dup), so A1 moves to processing and sub_dup's sync finds a second live, paid subscription.
 */
export async function arrangeDuplicateRace(h: Harness) {
  await h.pending(A1, "cs_1");
  h.stripe.addSession({
    id: "cs_1",
    subscription: "sub_dup",
    invoice: "in_dup",
    metadata: { team: "acme", attempt_id: A1 },
  });
  h.stripe.addSubscription({ id: "sub_dup", status: "active", team: "acme", attemptId: A1 });
  h.stripe.addInvoice("in_dup", "pi_dup", 4900);
  h.stripe.addSession({ id: "cs_own", subscription: "sub_own", invoice: "in_own", metadata: { team: "acme" } });
  h.stripe.addSubscription({ id: "sub_own", status: "active", team: "acme", attemptId: MISSING });
  h.stripe.addInvoice("in_own", "pi_own", 4900);
}
export const takeoverBySubOwn = () =>
  subEvent("customer.subscription.created", "sub_own", { team: "acme", attempt_id: MISSING });
