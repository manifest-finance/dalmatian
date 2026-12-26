// BillingStore, in memory and against DynamoDB Local, through the same cases. Races are
// written as explicit orderings: each step awaits the one before, and a sync's Stripe fetch is a callback the test
// controls, so a commit can be made to land between another sync's read and its commit. The DynamoDB half needs
// DYNAMODB_ENDPOINT, as test/dynamo/dynamo.test.ts does, and is skipped without it.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { syncSubscription, SyncContendedError, SYNC_ATTEMPTS } from "../../src/billing/sync.js";
import {
  ATTEMPT_TTL_SECONDS,
  AttemptTransitionError,
  emptyBilling,
  newAttemptId,
  ROUTE_TRANSITIONS,
  SYNC_TRANSITIONS,
  isTerminal,
  type AttemptState,
  type CleanupRow,
  type SubscriptionSnapshot,
} from "../../src/domain/billing.js";
import { paidPlan } from "../../src/domain/plans.js";
import { createTables } from "../../src/store/dynamo-tables.js";
import { DynamoBillingStore, DynamoStores, documentClient, type DynamoTables } from "../../src/store/dynamo.js";
import { MemoryStores } from "../../src/store/memory.js";
import { BillingManagedError, type BillingStore, type Stores } from "../../src/store/types.js";

const endpoint = process.env.DYNAMODB_ENDPOINT;
const clientConfig = {
  endpoint,
  region: "us-east-2",
  credentials: { accessKeyId: "local", secretAccessKey: "local" },
};

const T0 = Date.parse("2026-12-07T18:00:00Z");
const PRO = paidPlan("pro")!;
// The attempt transitions, written out by hand (From, To) rather than taken from the code under test.
const ADR_ROUTE = [
  "reserving -> pending",
  "reserving -> processing",
  "reserving -> expired",
  "pending -> expired",
  "reserving -> abandoned",
  "pending -> processing",
];
const ADR_SYNC = [
  "reserving -> processing",
  "pending -> processing",
  "reserving -> complete",
  "pending -> complete",
  "processing -> complete",
  "reserving -> failed",
  "pending -> failed",
  "processing -> failed",
  "reserving -> duplicate",
  "pending -> duplicate",
  "processing -> duplicate",
];
const edge = (e: string) => e.split(" -> ") as [AttemptState, AttemptState];
const STATES: AttemptState[] = [
  "reserving",
  "pending",
  "processing",
  "complete",
  "failed",
  "expired",
  "abandoned",
  "duplicate",
];

interface Backend {
  name: string;
  setup(this: Mocha.Context): Promise<Stores>;
  /** The raw stored attempt item's ttl, where the backend has one. */
  rawTtl?: (stores: Stores, team: string, id: string) => Promise<unknown>;
  /**
   * The same store, except that the first time it is about to commit (`commit`: a sync's transaction; `transition`:
   * a route transition's conditional write) it runs `hook` first. In DynamoDB the hook runs after the store's own
   * reads, immediately before it sends the write, so the write's condition is what decides.
   */
  barrier(stores: Stores, at: "commit" | "transition", hook: () => Promise<void>): BillingStore;
}

/** A memory store is atomic per call, so the barrier only has to run before the call. */
function memoryBarrier(stores: Stores, at: "commit" | "transition", hook: () => Promise<void>): BillingStore {
  const target = stores.billing;
  const method = at === "commit" ? "commitSync" : "transitionAttempt";
  let fired = false;
  return new Proxy(target, {
    get(t, p) {
      const v = (t as any)[p];
      if (typeof v !== "function") return v;
      if (p !== method) return v.bind(t);
      return async (...args: unknown[]) => {
        if (!fired) {
          fired = true;
          await hook();
        }
        return v.apply(t, args);
      };
    },
  });
}

let tables: DynamoTables;
const backends: Backend[] = [
  { name: "memory", setup: async () => new MemoryStores(), barrier: memoryBarrier },
  {
    name: "DynamoDB Local",
    async setup() {
      if (!endpoint) {
        console.log("    DYNAMODB_ENDPOINT is not set; skipping the DynamoDB billing tests");
        this.skip();
      }
      const suffix = randomBytes(4).toString("hex");
      tables = { teams: `teams-${suffix}`, plans: `plans-${suffix}`, alerts: `alerts-${suffix}` };
      await createTables(new DynamoDBClient(clientConfig), tables);
      return new DynamoStores(documentClient(clientConfig), tables);
    },
    barrier(_stores, at, hook) {
      const db = documentClient(clientConfig);
      const command = at === "commit" ? "TransactWriteCommand" : "UpdateCommand";
      let fired = false;
      const wrapped = {
        send: async (cmd: any) => {
          if (!fired && cmd.constructor.name === command) {
            fired = true;
            await hook();
          }
          return db.send(cmd);
        },
      };
      return new DynamoBillingStore(wrapped as any, tables.teams);
    },
    rawTtl: async (_s, team, id) =>
      (
        await documentClient(clientConfig).send(
          new GetCommand({ TableName: tables.teams, Key: { pk: `BILLING#${team}`, sk: `ATTEMPT#${id}` } }),
        )
      ).Item?.ttl,
  },
];

for (const backend of backends) {
  describe(`billing store (${backend.name})`, function () {
    let stores: Stores;
    let slug: string;

    before(async function () {
      stores = await backend.setup.call(this);
    });

    beforeEach(async () => {
      slug = `b-${randomBytes(4).toString("hex")}`;
      await stores.teams.putTeam({ slug, name: "Billing", plan: "personal", limit: 10 });
    });

    const billing = () => stores.billing;
    const teamPlan = async () => (await billing().syncState(slug)).team;

    /** Reserves a new attempt at the current version, as the route's step 6 does. */
    const reserve = async (plan = "pro") => {
      const id = newAttemptId();
      const b = await billing().get(slug);
      const r = await billing().reserve(
        {
          id,
          team: slug,
          plan,
          request: { mode: "subscription", "metadata[attempt_id]": id },
          reservedAt: T0,
          createdBy: "user:1",
        },
        b.version,
      );
      assert.equal(r, "reserved");
      return id;
    };

    /** A new attempt in a non-terminal state, reached through the route's transitions. */
    const attemptIn = async (state: AttemptState) => {
      const id = await reserve();
      if (state === "pending")
        assert.ok(
          (
            await billing().transitionAttempt(
              slug,
              id,
              "reserving",
              "pending",
              { sessionId: `cs_${id}`, url: "https://checkout.stripe.com/c/pay/cs", expiresAt: T0 + 3600_000 },
              T0 + 1,
            )
          ).ok,
        );
      if (state === "processing")
        assert.ok((await billing().transitionAttempt(slug, id, "reserving", "processing", {}, T0 + 1)).ok);
      return id;
    };

    const snapshot = (patch: Partial<SubscriptionSnapshot> = {}): SubscriptionSnapshot => ({
      id: `sub_${randomBytes(4).toString("hex")}`,
      status: "active",
      lookupKey: PRO.lookupKey,
      pricePlan: "pro",
      attemptId: null,
      paymentStatus: "paid",
      currentPeriodEnd: T0 + 30 * 86400_000,
      cancelsAt: null,
      billingEmail: "payer@example.com",
      firstInvoice: { id: "in_1", paymentIntentId: "pi_1", amount: 4900 },
      ...patch,
    });

    const sync = (s: SubscriptionSnapshot | (() => Promise<SubscriptionSnapshot>)) =>
      syncSubscription(billing(), slug, typeof s === "function" ? s : async () => s, () => T0 + 10_000);

    /** A completed takeover by a fresh subscription, through the real sync. */
    const takeover = async () => {
      const id = await attemptIn("pending");
      const s = snapshot({ attemptId: id });
      const r = await sync(s);
      assert.equal(r.outcome === "committed" && r.decision.case, "2d");
      return { attemptId: id, sub: s };
    };

    /** A takeover by a subscription whose attempt row is missing (case 2d still moves ownership). */
    const takeoverWithoutAttempt = async (patch: Partial<SubscriptionSnapshot> = {}) => {
      const s = snapshot({ attemptId: null, ...patch });
      const r = await sync(s);
      assert.equal(r.outcome === "committed" && r.decision.case, "2d");
      return { sub: s, decision: r.outcome === "committed" ? r.decision : null };
    };

    /** A sync commit that only moves one attempt, at the current version. */
    const commitMove = async (id: string, from: AttemptState, to: AttemptState) => {
      const b = await billing().get(slug);
      return billing().commitSync(slug, {
        expectedVersion: b.version,
        decision: {
          billing: { ...b, version: b.version + 1 },
          team: null,
          attempt: { id, from, to, fields: {} },
          cleanup: null,
          fences: [],
        },
        now: T0 + 5_000,
      });
    };

    describe("billing item", () => {
      it("reads as empty at version 0 before anything is stored", async () => {
        const fresh = `never-${slug}`;
        assert.deepEqual(await billing().get(fresh), emptyBilling(fresh));
      });

      it("putTeam creates the billing item and records the plan as the base", async () => {
        const b = await billing().get(slug);
        assert.deepEqual([b.version, b.basePlan, b.baseLimit, b.ownerSubscriptionId], [1, "personal", 10, null]);
      });

      it("stores the Customer once: a later id is ignored and the version moves only on the first write", async () => {
        const v = (await billing().get(slug)).version;
        assert.equal(await billing().setCustomer(slug, "cus_first"), "cus_first");
        assert.equal(await billing().setCustomer(slug, "cus_second"), "cus_first");
        const b = await billing().get(slug);
        assert.deepEqual([b.customerId, b.version], ["cus_first", v + 1]);
      });

      it("two concurrent Customer writes agree on one Customer", async () => {
        const [a, b] = await Promise.all([billing().setCustomer(slug, "cus_a"), billing().setCustomer(slug, "cus_b")]);
        assert.equal(a, b);
        assert.equal((await billing().get(slug)).customerId, a);
      });
    });

    // Account deletion.
    describe("after account deletion", () => {
      /** Tombstones the team as DELETE /v1/me does, through its sole owner. */
      const tombstone = async () => {
        const o = `user:u_${randomBytes(4).toString("hex")}`;
        await stores.teams.addMember(slug, o);
        const t = (await stores.teams.getTeam(slug, [o]))!;
        const v = (await billing().get(slug)).version;
        const actor = { user: o, principals: [o] };
        assert.equal(await stores.teams.deleteTeam(slug, t.revision, v, actor, { forget: true }), "deleted");
      };

      it("clearBillingEmail removes only the billing email, once, and writes nothing for a team never billed", async () => {
        const { sub } = await takeover();
        const before = await billing().get(slug);
        assert.equal(before.billingEmail, "payer@example.com");
        await billing().clearBillingEmail(slug);
        const after = await billing().get(slug);
        assert.deepEqual(after, { ...before, billingEmail: null, version: before.version + 1 });
        assert.equal(after.ownerSubscriptionId, sub.id);
        await billing().clearBillingEmail(slug);
        assert.equal((await billing().get(slug)).version, before.version + 1);
        const never = `never-${slug}`;
        await billing().clearBillingEmail(never);
        assert.deepEqual(await billing().get(never), emptyBilling(never));
      });

      it("a sync for a tombstoned team answers no_team and writes nothing, so no plan comes back", async () => {
        const { sub } = await takeover();
        await billing().clearBillingEmail(slug);
        await tombstone();
        const before = await billing().get(slug);
        assert.equal((await billing().syncState(slug)).team, null);
        const r = await sync(snapshot({ id: sub.id, status: "canceled", billingEmail: "payer@example.com" }));
        assert.equal(r.outcome, "no_team");
        assert.deepEqual(await billing().get(slug), before);
      });

      it("a sync that read the state before the tombstone writes nothing after it, not even the billing email", async () => {
        const { sub } = await takeover();
        const ended = snapshot({ id: sub.id, status: "canceled", billingEmail: "payer@example.com" });
        await sync(ended);
        await billing().clearBillingEmail(slug);
        let deleted: unknown;
        const r = await syncSubscription(
          billing(),
          slug,
          async () => {
            // The tombstone lands while this sync is asking Stripe.
            if (deleted === undefined) {
              await tombstone();
              deleted = await billing().get(slug);
            }
            return ended;
          },
          () => T0 + 5_000,
        );
        assert.equal(r.outcome, "no_team");
        assert.deepEqual(await billing().get(slug), deleted);
        assert.equal((await billing().get(slug)).billingEmail, null);
      });

      it("the tombstone itself drops a billing email that a sync wrote back after it was cleared", async () => {
        const { sub } = await takeover();
        await billing().clearBillingEmail(slug);
        await sync(snapshot({ id: sub.id, status: "unpaid", billingEmail: "payer@example.com" }));
        const before = await billing().get(slug);
        assert.equal(before.billingEmail, "payer@example.com");
        await tombstone();
        assert.deepEqual(await billing().get(slug), { ...before, billingEmail: null, version: before.version + 1 });
      });

      it("a commit that writes a plan onto a tombstoned team conflicts and writes nothing", async () => {
        await tombstone();
        const b = await billing().get(slug);
        const r = await billing().commitSync(slug, {
          expectedVersion: b.version,
          decision: {
            billing: { ...b, version: b.version + 1, plan: "pro" },
            team: { plan: "pro", limit: PRO.limit },
            attempt: null,
            cleanup: null,
            fences: [],
          },
          now: T0 + 5_000,
        });
        assert.equal(r, "conflict");
        assert.deepEqual(await billing().get(slug), b);
        assert.equal((await billing().syncState(slug)).team, null);
      });
    });

    describe("reservation", () => {
      it("writes the attempt as reserving with its frozen request, and names it as the current attempt", async () => {
        await billing().setCustomer(slug, "cus_1");
        const v = (await billing().get(slug)).version;
        const id = await reserve();
        const b = await billing().get(slug);
        assert.deepEqual([b.currentAttemptId, b.version, b.customerId], [id, v + 1, "cus_1"]);
        const a = (await billing().getAttempt(slug, id))!;
        assert.deepEqual([a.state, a.plan, a.request["metadata[attempt_id]"], a.ttl], ["reserving", "pro", id, null]);
      });

      it("two concurrent reservations at one version: exactly one is made", async () => {
        const v = (await billing().get(slug)).version;
        const ids = [newAttemptId(), newAttemptId()];
        const results = await Promise.all(
          ids.map((id) =>
            billing().reserve({ id, team: slug, plan: "pro", request: {}, reservedAt: T0, createdBy: "user:1" }, v),
          ),
        );
        assert.deepEqual([...results].sort(), ["conflict", "reserved"]);
        const winner = ids[results.indexOf("reserved")];
        const loser = ids[results.indexOf("conflict")];
        assert.equal((await billing().get(slug)).currentAttemptId, winner);
        assert.equal(await billing().getAttempt(slug, loser), null, "the losing reservation wrote no row");
      });

      it("a reservation racing a takeover: the takeover moves the version, so the reservation is refused", async () => {
        const before = await billing().get(slug); // the route's step 2
        await takeover(); // commits between the route's read and its reservation
        const r = await billing().reserve(
          { id: newAttemptId(), team: slug, plan: "pro", request: {}, reservedAt: T0, createdBy: "user:1" },
          before.version,
        );
        assert.equal(r, "conflict");
        const again = await billing().get(slug); // the route reads again and finds a live owner
        assert.equal(again.ownerStatus, "active");
      });
    });

    describe("attempt transitions", () => {
      it("the stores' tables are the ADR's tables", () => {
        const key = ([f, t]: readonly [string, string]) => `${f} -> ${t}`;
        assert.deepEqual(ROUTE_TRANSITIONS.map(key).sort(), [...ADR_ROUTE].sort());
        assert.deepEqual(SYNC_TRANSITIONS.map(key).sort(), [...ADR_SYNC].sort());
      });

      for (const [from, to] of ADR_ROUTE.map(edge)) {
        it(`route: ${from} -> ${to}`, async () => {
          const id = await attemptIn(from);
          const r = await billing().transitionAttempt(slug, id, from, to, { sessionId: "cs_x" }, T0 + 2_000);
          assert.ok(r.ok);
          const a = (await billing().getAttempt(slug, id))!;
          assert.deepEqual([a.state, a.sessionId, a.updatedAt], [to, "cs_x", T0 + 2_000]);
          assert.equal(a.ttl, isTerminal(to) ? Math.floor((T0 + 2_000) / 1000) + ATTEMPT_TTL_SECONDS : null);
          if (backend.rawTtl) assert.equal(await backend.rawTtl(stores, slug, id), a.ttl ?? undefined);
        });
      }

      for (const [from, to] of ADR_SYNC.map(edge)) {
        it(`sync: ${from} -> ${to}`, async () => {
          const id = await attemptIn(from);
          assert.equal(await commitMove(id, from, to), "committed");
          const a = (await billing().getAttempt(slug, id))!;
          assert.equal(a.state, to);
          assert.equal(a.ttl, isTerminal(to) ? Math.floor((T0 + 5_000) / 1000) + ATTEMPT_TTL_SECONDS : null);
        });
      }

      it("refuses every transition outside the table for its caller, and writes nothing", async () => {
        const id = await attemptIn("pending");
        const v = (await billing().get(slug)).version;
        for (const from of STATES)
          for (const to of STATES) {
            if (!ADR_ROUTE.includes(`${from} -> ${to}`))
              await assert.rejects(billing().transitionAttempt(slug, id, from, to, {}, T0), AttemptTransitionError);
            if (!ADR_SYNC.includes(`${from} -> ${to}`))
              await assert.rejects(commitMove(id, from, to), AttemptTransitionError);
          }
        assert.equal((await billing().getAttempt(slug, id))!.state, "pending");
        assert.equal((await billing().get(slug)).version, v);
      });

      it("a transition from a state the row has left fails its condition and returns the row as it is", async () => {
        const id = await attemptIn("processing");
        const r = await billing().transitionAttempt(slug, id, "pending", "expired", {}, T0);
        assert.deepEqual([r.ok, r.attempt?.state], [false, "processing"]);
        const v = (await billing().get(slug)).version;
        assert.equal(await commitMove(id, "pending", "complete"), "conflict");
        assert.equal((await billing().get(slug)).version, v, "the lost sync wrote nothing");
      });

      it("a subscription event before the route stores its Checkout response: sync moves reserving to processing", async () => {
        const id = await attemptIn("reserving");
        const r = await sync(snapshot({ attemptId: id, status: "incomplete", paymentStatus: "unpaid" }));
        assert.equal(r.outcome === "committed" && r.decision.case, "2a");
        // The route's step 8 then loses its condition and returns the attempt as it now is.
        const late = await billing().transitionAttempt(slug, id, "reserving", "pending", { sessionId: "cs_late" }, T0);
        assert.deepEqual([late.ok, late.attempt?.state], [false, "processing"]);
      });

      it("a route write racing a webhook, route first: the route expires the attempt, then payment still takes ownership", async () => {
        const id = await attemptIn("pending");
        const s = snapshot({ attemptId: id });
        let fetched = 0;
        const r = await sync(async () => {
          // The route's expire lands after the sync read the attempt state but before it commits.
          if (fetched++ === 0)
            assert.ok((await billing().transitionAttempt(slug, id, "pending", "expired", {}, T0)).ok);
          return s;
        });
        assert.equal(r.outcome === "committed" && r.decision.case, "2d");
        assert.equal((await billing().get(slug)).ownerSubscriptionId, s.id, "the payment is real");
        assert.equal((await billing().getAttempt(slug, id))!.state, "expired");
        assert.deepEqual(await teamPlan(), { plan: "pro", limit: PRO.limit });
      });

      it("a route write racing a webhook, sync first: the route's expire loses and sees the attempt complete", async () => {
        const { attemptId } = await takeover();
        const r = await billing().transitionAttempt(slug, attemptId, "pending", "expired", {}, T0);
        assert.deepEqual([r.ok, r.attempt?.state], [false, "complete"]);
      });
    });

    describe("subscription sync", () => {
      it("takeover: one transaction moves ownership, the team's plan, the base and the attempt", async () => {
        const { attemptId, sub } = await takeover();
        const b = await billing().get(slug);
        assert.deepEqual(
          [b.ownerSubscriptionId, b.ownerStatus, b.plan, b.basePlan, b.baseLimit],
          [sub.id, "active", "pro", "personal", 10],
        );
        assert.deepEqual(await teamPlan(), { plan: "pro", limit: PRO.limit });
        assert.equal((await billing().getAttempt(slug, attemptId))!.subscriptionId, sub.id);
      });

      it("the owner ending returns the team to its base, and a later replay of the old active event cannot undo it", async () => {
        const { sub } = await takeover();
        await sync({ ...sub, status: "canceled" });
        assert.deepEqual(await teamPlan(), { plan: "personal", limit: 10 });
        // A delayed `active` event syncs current state, which is canceled; replaying it changes nothing.
        await sync({ ...sub, status: "canceled" });
        assert.deepEqual(await teamPlan(), { plan: "personal", limit: 10 });
      });

      it("a stale sync loses to a newer one: it reads, fetches and decides again", async () => {
        const { sub } = await takeover();
        const fetches: string[] = [];
        const r = await sync(async () => {
          if (fetches.length === 0) {
            // While this sync holds its first, older snapshot (active), a newer sync commits the cancellation.
            await sync({ ...sub, status: "canceled" });
            fetches.push("active");
            return { ...sub, status: "active" };
          }
          fetches.push("canceled");
          return { ...sub, status: "canceled" };
        });
        assert.deepEqual(fetches, ["active", "canceled"], "the stale snapshot never committed");
        assert.equal(r.outcome === "committed" && r.decision.billing.ownerStatus, "canceled");
        assert.deepEqual(await teamPlan(), { plan: "personal", limit: 10 });
      });

      it("gives up after the bounded retries when every try loses its condition", async () => {
        const { sub } = await takeover();
        let fetches = 0;
        await assert.rejects(
          sync(async () => {
            fetches++;
            // An ops change lands between every read and its commit.
            await stores.teams.putTeam({ slug, name: "B", plan: "pro", limit: PRO.limit }, { force: true });
            return sub;
          }),
          SyncContendedError,
        );
        assert.equal(fetches, SYNC_ATTEMPTS);
      });

      it("a late event for a superseded subscription changes nothing", async () => {
        const first = await takeover();
        await sync({ ...first.sub, status: "canceled" });
        const second = await takeover();
        const before = await billing().get(slug);
        const r = await sync({ ...first.sub, status: "canceled" });
        assert.equal(r.outcome === "committed" && r.decision.case, "2c");
        const after = await billing().get(slug);
        assert.equal(after.ownerSubscriptionId, second.sub.id);
        assert.equal(after.version, before.version + 1, "every sync advances the version");
        assert.deepEqual(await teamPlan(), { plan: "pro", limit: PRO.limit });
      });

      it("duplicate: a second paid subscription records its cleanup and marks its own attempt, once", async () => {
        const id = await attemptIn("pending");
        await takeoverWithoutAttempt();
        const dup = snapshot({ attemptId: id });
        const r = await sync(dup);
        assert.equal(r.outcome === "committed" && r.decision.case, "2e");
        assert.equal((await billing().getAttempt(slug, id))!.state, "duplicate");
        const c = (await billing().getCleanup(dup.id))!;
        assert.deepEqual(
          [c.team, c.attemptId, c.paymentIntentId, c.amount, c.state, c.canceled],
          [slug, id, "pi_1", 4900, "open", false],
        );
        // A replay finds the row and commits without writing another.
        const again = await sync(dup);
        assert.equal(again.outcome === "committed" && again.decision.cleanup, null);
      });

      it("a team that does not exist is left alone", async () => {
        const r = await syncSubscription(
          billing(),
          `missing-${slug}`,
          async () => snapshot(),
          () => T0,
        );
        assert.deepEqual(r, { outcome: "no_team" });
      });
    });

    describe("putTeam guard", () => {
      it("refuses a team a live subscription owns, unless forced", async () => {
        await takeover();
        await assert.rejects(
          stores.teams.putTeam({ slug, name: "Billing", plan: "ops", limit: 5 }),
          BillingManagedError,
        );
        assert.deepEqual(await teamPlan(), { plan: "pro", limit: PRO.limit });
        await stores.teams.putTeam({ slug, name: "Billing", plan: "ops", limit: 5 }, { force: true });
        assert.deepEqual(await teamPlan(), { plan: "ops", limit: 5 });
      });

      it("allows a team whose owner is no longer live, and advances the billing version", async () => {
        const { sub } = await takeover();
        await sync({ ...sub, status: "canceled" });
        const v = (await billing().get(slug)).version;
        await stores.teams.putTeam({ slug, name: "Billing", plan: "ops", limit: 5 });
        assert.equal((await billing().get(slug)).version, v + 1);
      });

      it("a sync that read the plan before an ops change loses its condition and records the new plan as its base", async () => {
        await billing().setCustomer(slug, "cus_1");
        const id = await attemptIn("pending");
        const s = snapshot({ attemptId: id });
        let fetched = 0;
        await sync(async () => {
          if (fetched++ === 0) await stores.teams.putTeam({ slug, name: "Billing", plan: "ops", limit: 5 });
          return s;
        });
        const b = await billing().get(slug);
        assert.deepEqual([b.basePlan, b.baseLimit], ["ops", 5]);
      });
    });

    describe("cleanup rows", () => {
      const row = (sub: string): CleanupRow => ({
        subscriptionId: sub,
        team: slug,
        attemptId: null,
        invoiceId: "in_1",
        paymentIntentId: "pi_1",
        amount: 4900,
        canceled: false,
        refundIds: [],
        refunded: false,
        state: "open",
        failures: 0,
        lastError: null,
        createdAt: T0,
        reopenedAt: null,
        version: 0,
      });

      it("records progress while open, moves open -> done -> open, and refuses done -> done", async () => {
        const id = await attemptIn("pending");
        await takeoverWithoutAttempt();
        const dup = snapshot({ attemptId: id });
        await sync(dup);
        assert.ok((await billing().openCleanups()).some((c) => c.subscriptionId === dup.id));
        assert.equal(
          await billing().updateCleanup(
            dup.id,
            { state: "open", version: 0 },
            { canceled: true, failures: 1, lastError: "boom" },
          ),
          "updated",
        );
        assert.equal(
          await billing().updateCleanup(
            dup.id,
            { state: "open", version: 1 },
            { refundIds: ["re_1"], refunded: true, state: "done", lastError: null },
          ),
          "updated",
        );
        assert.deepEqual(
          { ...(await billing().getCleanup(dup.id))!, createdAt: T0 },
          {
            ...row(dup.id),
            attemptId: id,
            canceled: true,
            failures: 1,
            refundIds: ["re_1"],
            refunded: true,
            state: "done",
            version: 2,
          },
        );
        assert.ok(!(await billing().openCleanups()).some((c) => c.subscriptionId === dup.id));
        assert.equal(
          await billing().updateCleanup(dup.id, { state: "open", version: 2 }, { failures: 2 }),
          "conflict",
          "it is done",
        );
        await assert.rejects(billing().updateCleanup(dup.id, { state: "done", version: 2 }, { state: "done" }));
        assert.equal(
          await billing().updateCleanup(dup.id, { state: "done", version: 2 }, { state: "open", reopenedAt: T0 + 1 }),
          "updated",
        );
        assert.equal((await billing().getCleanup(dup.id))!.reopenedAt, T0 + 1);
      });

      it("moves open -> needs_operator, lists it nowhere, and refuses every move out of it", async () => {
        const id = await attemptIn("pending");
        await takeoverWithoutAttempt();
        const dup = snapshot({ attemptId: id });
        await sync(dup);
        await assert.rejects(
          billing().updateCleanup(dup.id, { state: "done", version: 0 }, { state: "needs_operator" }),
          "done -> needs_operator goes through a reopen",
        );
        assert.equal(
          await billing().updateCleanup(dup.id, { state: "open", version: 0 }, { state: "needs_operator" }),
          "updated",
        );
        assert.equal((await billing().getCleanup(dup.id))!.state, "needs_operator");
        assert.ok(!(await billing().openCleanups()).some((c) => c.subscriptionId === dup.id));
        for (const to of ["open", "done", "needs_operator"] as const)
          await assert.rejects(
            billing().updateCleanup(dup.id, { state: "needs_operator", version: 1 }, { state: to }),
            `needs_operator -> ${to}`,
          );
        await assert.rejects(
          billing().updateCleanup(dup.id, { state: "needs_operator", version: 1 }, { failures: 1 }),
          "no progress is recorded on a terminal row",
        );
      });
    });

    describe("review regressions", () => {
      it("a reservation is refused while the current attempt is live, even at a fresh version", async () => {
        const a = await reserve();
        const v = (await billing().get(slug)).version;
        const b = newAttemptId();
        const blocked = await billing().reserve(
          { id: b, team: slug, plan: "pro", request: {}, reservedAt: T0, createdBy: "user:1" },
          v,
        );
        assert.equal(blocked, "blocked");
        assert.equal(await billing().getAttempt(slug, b), null);
        assert.equal((await billing().get(slug)).currentAttemptId, a);
        // Once the current attempt is terminal, the next reservation is made.
        assert.ok((await billing().transitionAttempt(slug, a, "reserving", "abandoned", {}, T0)).ok);
        const again = await billing().reserve(
          { id: b, team: slug, plan: "pro", request: {}, reservedAt: T0, createdBy: "user:1" },
          (await billing().get(slug)).version,
        );
        assert.equal(again, "reserved");
      });

      it("a reservation is refused while a live subscription owns the team", async () => {
        await takeoverWithoutAttempt();
        const r = await billing().reserve(
          { id: newAttemptId(), team: slug, plan: "pro", request: {}, reservedAt: T0, createdBy: "user:1" },
          (await billing().get(slug)).version,
        );
        assert.equal(r, "blocked");
      });

      it("a first takeover racing an ops plan change records the new plan as its base", async () => {
        // No billing item yet: the sync reads version 0 and personal/10, then ops assigns ops/5 during its fetch.
        const s = snapshot({ attemptId: null });
        let fetched = 0;
        await sync(async () => {
          if (fetched++ === 0) await stores.teams.putTeam({ slug, name: "Billing", plan: "ops", limit: 5 });
          return s;
        });
        assert.equal(fetched, 2, "the stale read lost its condition");
        const b = await billing().get(slug);
        assert.deepEqual([b.basePlan, b.baseLimit], ["ops", 5]);
        await sync({ ...s, status: "canceled" });
        assert.deepEqual(await teamPlan(), { plan: "ops", limit: 5 });
      });

      it("an ops plan set after the owner ended survives a replay of the ended owner", async () => {
        const { sub } = await takeoverWithoutAttempt();
        await sync({ ...sub, status: "canceled" });
        assert.deepEqual(await teamPlan(), { plan: "personal", limit: 10 });
        await stores.teams.putTeam({ slug, name: "Billing", plan: "ops", limit: 5 });
        await sync({ ...sub, status: "canceled" });
        assert.deepEqual(await teamPlan(), { plan: "ops", limit: 5 });
      });

      it("a recorded duplicate never takes ownership, even after the owner ends", async () => {
        const d = await attemptIn("pending");
        const owner = await takeoverWithoutAttempt();
        const dup = snapshot({ attemptId: d });
        const first = await sync(dup);
        assert.equal(first.outcome === "committed" && first.decision.case, "2e");
        await sync({ ...owner.sub, status: "canceled" });
        const r = await sync(dup); // still live and paid, with its refund queued
        assert.equal(r.outcome === "committed" && r.decision.case, "2e");
        const b = await billing().get(slug);
        assert.equal(b.ownerSubscriptionId, owner.sub.id);
        assert.deepEqual(await teamPlan(), { plan: "personal", limit: 10 });
        assert.equal((await billing().getCleanup(dup.id))!.state, "open");
      });

      it("takeover follow-ups are persisted with the takeover and returned until completed", async () => {
        const first = await takeoverWithoutAttempt();
        await sync({ ...first.sub, status: "paused" });
        const second = await takeoverWithoutAttempt();
        const cancel = { kind: "cancel_subscription", subscriptionId: first.sub.id } as const;
        assert.deepEqual(second.decision!.followUps, [cancel]);
        // The process stops before cancelling; a replay of the new owner (case 1) still returns the action.
        const replay = await sync(second.sub);
        assert.equal(replay.outcome === "committed" && replay.decision.case, "1");
        assert.deepEqual(replay.outcome === "committed" && replay.decision.followUps, [cancel]);
        assert.deepEqual((await billing().get(slug)).pendingActions, [cancel]);
        await billing().completeAction(slug, cancel);
        const after = await sync(second.sub);
        assert.deepEqual(after.outcome === "committed" && after.decision.followUps, []);
        assert.deepEqual((await billing().get(slug)).pendingActions, []);
      });

      it("a former owner with its takeover cancellation still pending cannot take ownership again", async () => {
        // A owns, A pauses, B takes over and queues cancel(A), B is canceled before the action runs, A resumes.
        const a = await takeoverWithoutAttempt();
        await sync({ ...a.sub, status: "paused" });
        const b = await takeoverWithoutAttempt();
        const cancel = { kind: "cancel_subscription", subscriptionId: a.sub.id } as const;
        assert.deepEqual(b.decision!.followUps, [cancel]);
        await sync({ ...b.sub, status: "canceled" });
        const r = await sync(a.sub); // A is active and its session paid
        assert.equal(r.outcome === "committed" && r.decision.case, "2c");
        assert.deepEqual(r.outcome === "committed" && r.decision.followUps, [cancel]);
        const after = await billing().get(slug);
        assert.equal(after.ownerSubscriptionId, b.sub.id);
        assert.deepEqual(after.pendingActions, [cancel]);
        assert.deepEqual(await teamPlan(), { plan: "personal", limit: 10 });
      });

      it("a former owner with its cancellation pending is not recorded as a duplicate of a live owner", async () => {
        const a = await takeoverWithoutAttempt();
        await sync({ ...a.sub, status: "paused" });
        const b = await takeoverWithoutAttempt();
        const r = await sync(a.sub); // A resumes while B is still live
        assert.equal(r.outcome === "committed" && r.decision.case, "2c");
        assert.equal(await billing().getCleanup(a.sub.id), null);
        assert.equal((await billing().get(slug)).ownerSubscriptionId, b.sub.id);
      });

      it("a stale cleanup write cannot undo a reopen after a refund failure", async () => {
        const d = await attemptIn("pending");
        await takeoverWithoutAttempt();
        const dup = snapshot({ attemptId: d });
        await sync(dup);
        const a = (await billing().getCleanup(dup.id))!;
        const b = (await billing().getCleanup(dup.id))!; // a second resume reads the same row
        assert.equal(
          await billing().updateCleanup(
            dup.id,
            { state: "open", version: a.version },
            { state: "done", refunded: true },
          ),
          "updated",
        );
        const done = (await billing().getCleanup(dup.id))!;
        assert.equal(
          await billing().updateCleanup(
            dup.id,
            { state: "done", version: done.version },
            { state: "open", refunded: false, reopenedAt: T0 + 1 },
          ),
          "updated",
        );
        assert.equal(
          await billing().updateCleanup(
            dup.id,
            { state: "open", version: b.version },
            { state: "done", refunded: true },
          ),
          "conflict",
        );
        const row = (await billing().getCleanup(dup.id))!;
        assert.deepEqual([row.state, row.refunded], ["open", false]);
        assert.ok((await billing().openCleanups()).some((c) => c.subscriptionId === dup.id));
      });

      it("a route expiry that lands after the sync read the attempt fails the sync's condition, which retries", async () => {
        const id = await attemptIn("pending");
        const s = snapshot({ attemptId: id });
        let fetches = 0;
        const store = backend.barrier(stores, "commit", async () => {
          assert.ok((await billing().transitionAttempt(slug, id, "pending", "expired", {}, T0)).ok);
        });
        const r = await syncSubscription(
          store,
          slug,
          async () => (fetches++, s),
          () => T0 + 10_000,
        );
        assert.equal(fetches, 2, "the first commit lost its condition");
        assert.equal(r.outcome === "committed" && r.decision.case, "2d");
        assert.equal(r.outcome === "committed" && r.decision.attempt, null);
        assert.equal((await billing().getAttempt(slug, id))!.state, "expired");
        assert.equal((await billing().get(slug)).ownerSubscriptionId, s.id);
      });

      it("a takeover that lands after the route read the attempt fails the route's condition", async () => {
        const id = await attemptIn("pending");
        const store = backend.barrier(stores, "transition", async () => {
          await sync(snapshot({ attemptId: id }));
        });
        const r = await store.transitionAttempt(slug, id, "pending", "expired", {}, T0);
        assert.deepEqual([r.ok, r.attempt?.state], [false, "complete"]);
      });

      it("a takeover fences the current attempt: a link published after its read is still expired", async () => {
        // An older attempt was paid; the team's current attempt is still being reserved when the takeover reads it.
        const old = await attemptIn("pending");
        assert.ok((await billing().transitionAttempt(slug, old, "pending", "expired", {}, T0)).ok);
        const current = await reserve();
        const s = snapshot({ attemptId: old });
        let fetches = 0;
        const store = backend.barrier(stores, "commit", async () => {
          assert.ok(
            (await billing().transitionAttempt(slug, current, "reserving", "pending", { sessionId: "cs_late" }, T0)).ok,
          );
        });
        const r = await syncSubscription(
          store,
          slug,
          async () => (fetches++, s),
          () => T0 + 10_000,
        );
        assert.equal(fetches, 2, "the takeover lost its condition on the current attempt");
        const expire = { kind: "expire_session", attemptId: current, sessionId: "cs_late" };
        assert.deepEqual(r.outcome === "committed" && r.decision.followUps, [expire]);
        assert.deepEqual((await billing().get(slug)).pendingActions, [expire]);
      });
    });
  });
}
