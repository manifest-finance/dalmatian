// RouterState semantics, run against the in-memory implementation always and
// against DynamoRouterState when DYNAMODB_ENDPOINT is set (dynamo.test.ts has
// the setup notes): delivery leases and chain steps, atomic fold claims, burst
// generations, resolves applied atomically with their resolved-at mark, and
// channel health.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { createStateTable } from "../../src/alerts/dynamo-tables.js";
import {
  DynamoRouterState,
  FOLD_WINDOW_MS,
  MemoryRouterState,
  foldKey,
  type FoldClaim,
  type FoldRecord,
  type RouterState,
} from "../../src/alerts/state.js";
import { documentClient } from "../../src/store/dynamo.js";

const endpoint = process.env.DYNAMODB_ENDPOINT;
// The real clock, not a fixed date: the state table has TTL on `expires_at`, which the store derives
// from this clock, and DynamoDB Local deletes expired items. A fixed date ages until its fold records
// (two days) are already expired when written, and they then vanish in the middle of a test.
const T0 = Math.floor(Date.now() / 60_000) * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const LEASE = 60_000;

type Make = (now: () => number) => Promise<RouterState>;

function record(c: FoldClaim): FoldRecord {
  assert.notEqual(c.role, "late");
  return (c as { record: FoldRecord }).record;
}

function contract(name: string, make: Make) {
  describe(`${name}: RouterState`, () => {
    let now: number;
    let s: RouterState;
    let n = 0;
    const id = () => `a${++n}-${randomBytes(3).toString("hex")}`;
    const key = () => foldKey("acme", `ops-${randomBytes(3).toString("hex")}`, "big-transfer");
    /** A resolve delivery at `at`, run under its own lease. */
    const resolve = async (k: string, at: number) => {
      const a = id();
      await s.acquire(a, "ops", { owner: "r", seq: 0, leaseMs: LEASE });
      return s.resolveFold(k, a, "ops", "r", iso(at));
    };

    beforeEach(async () => {
      now = T0;
      s = await make(() => now);
    });

    it("claims an alert once per owner", async () => {
      const a = id();
      assert.equal(await s.claimAlert(a, "evt-1"), "claimed");
      assert.equal(await s.claimAlert(a, "evt-1"), "claimed", "owner retry");
      assert.equal(await s.claimAlert(a, "evt-2"), "duplicate");
    });

    describe("delivery leases and chain steps", () => {
      it("one run of a step at a time; an expired lease can be taken over", async () => {
        const a = id();
        const first = await s.acquire(a, "ops", { owner: "r1", seq: 0, leaseMs: LEASE });
        assert.equal(first.outcome, "acquired");
        assert.equal(first.outcome === "acquired" && first.record.firstAt, T0);
        assert.equal((await s.acquire(a, "ops", { owner: "r2", seq: 0, leaseMs: LEASE })).outcome, "held");
        assert.equal((await s.acquire(a, "eng", { owner: "r2", seq: 0, leaseMs: LEASE })).outcome, "acquired");
        now += LEASE + 1;
        const taken = await s.acquire(a, "ops", { owner: "r2", seq: 0, leaseMs: LEASE });
        assert.equal(taken.outcome, "acquired");
        assert.equal(taken.outcome === "acquired" && taken.record.firstAt, T0, "first run time is kept");
        assert.equal(await s.settle(a, "ops", "r1", { status: "done" }), false, "the lost lease cannot settle");
        assert.equal(await s.checkpoint(a, "ops", "r1", { steps: ["post"] }), false);
        assert.equal(await s.settle(a, "ops", "r2", { status: "done" }), true);
      });

      it("advances the step once; older copies are stale, newer jobs early, terminal is done", async () => {
        const a = id();
        await s.acquire(a, "ops", { owner: "r1", seq: 0, leaseMs: LEASE });
        assert.equal((await s.acquire(a, "ops", { owner: "j1", seq: 1, leaseMs: LEASE })).outcome, "early");
        assert.equal(
          await s.settle(a, "ops", "r1", { status: "next", seq: 1, attempts: 1, notBefore: T0 + 5000 }),
          true,
        );
        assert.equal((await s.acquire(a, "ops", { owner: "r1b", seq: 0, leaseMs: LEASE })).outcome, "stale");
        const job = await s.acquire(a, "ops", { owner: "j1", seq: 1, leaseMs: LEASE });
        assert.equal(job.outcome, "acquired");
        assert.deepEqual(
          job.outcome === "acquired" && { attempts: job.record.attempts, notBefore: job.record.notBefore },
          { attempts: 1, notBefore: T0 + 5000 },
        );
        assert.equal(await s.settle(a, "ops", "j1", { status: "dead" }), true);
        assert.equal((await s.acquire(a, "ops", { owner: "j1b", seq: 1, leaseMs: LEASE })).outcome, "done");
        assert.equal((await s.getDelivery(a, "ops")).status, "dead");
      });

      it("checkpoints under the lease, and release frees the step without a transition", async () => {
        const a = id();
        await s.acquire(a, "ops", { owner: "r1", seq: 0, leaseMs: LEASE });
        const terminal = {
          reason: "rejected",
          attempt: 1,
          error: "webhook 403",
          failedAt: iso(T0),
          firstFailedAt: iso(T0),
        };
        assert.equal(
          await s.checkpoint(a, "ops", "r1", { steps: ["post"], messageId: "m1", replacing: "m0", terminal }),
          true,
        );
        await s.release(a, "ops", "r1");
        const again = await s.acquire(a, "ops", { owner: "r2", seq: 0, leaseMs: LEASE });
        assert.equal(again.outcome, "acquired");
        assert.deepEqual(
          again.outcome === "acquired" && [
            again.record.steps,
            again.record.messageId,
            again.record.replacing,
            again.record.terminal,
          ],
          [["post"], "m1", "m0", terminal],
        );
      });
    });

    describe("fold claims", () => {
      it("claims once per (alert, channel): a retry returns the stored claim and never counts twice", async () => {
        const k = key();
        const a1 = id();
        const a2 = id();
        const first = await s.claimFold(k, a1, "ops", iso(T0));
        assert.equal(first.role, "first");
        assert.deepEqual(await s.claimFold(k, a1, "ops", iso(T0)), first);
        const rep = await s.claimFold(k, a2, "ops", iso(T0 + 1000));
        assert.equal(rep.role, "repeat");
        assert.equal(record(rep).count, 2);
        assert.equal(record(rep).generation, record(first).generation);
        assert.deepEqual(await s.claimFold(k, a2, "ops", iso(T0 + 1000)), rep, "the repeat's retry");
        assert.equal((await s.getFold(k))?.count, 2);
        assert.deepEqual((await s.getDelivery(a2, "ops")).fold, rep, "the claim is on the delivery record");
        now += FOLD_WINDOW_MS + 1;
        const fresh = await s.claimFold(k, id(), "ops", iso(now));
        assert.equal(fresh.role, "first");
        assert.notEqual(record(fresh).generation, record(first).generation, "a new burst, a new generation");
      });

      it("concurrent claims count every alert exactly once", async () => {
        const k = key();
        await s.claimFold(k, id(), "ops", iso(T0));
        const claims = await Promise.all(Array.from({ length: 8 }, () => s.claimFold(k, id(), "ops", iso(T0 + 1))));
        assert.deepEqual(
          claims.map((c) => record(c).count).sort((x, y) => x - y),
          [2, 3, 4, 5, 6, 7, 8, 9],
        );
        assert.equal((await s.getFold(k))?.count, 9);
      });

      it("message ids are scoped to the open burst's generation", async () => {
        const k = key();
        const gen = record(await s.claimFold(k, id(), "ops", iso(T0))).generation;
        assert.equal(await s.setFoldMessage(k, "other-generation", "m0"), false);
        assert.equal(await s.setFoldMessage(k, gen, "m1"), true);
        assert.equal(await s.setFoldMessage(k, gen, "m2"), false, "first message wins");
        assert.equal(await s.setFoldMessage(k, gen, "m3", "m1"), true, "replacing the stored one");
        assert.equal((await s.getFold(k))?.messageId, "m3");
        const rep = await s.claimFold(k, id(), "ops", iso(T0 + 1));
        assert.equal(record(rep).messageId, "m3", "a repeat keeps the burst's message");
        assert.equal((await resolve(k, T0 + 2))?.kind, "close");
        assert.equal(await s.setFoldMessage(k, gen, "m4", "m3"), false, "a closed burst takes no message");
        assert.equal(await s.getFold(k), undefined);
      });
    });

    describe("resolves", () => {
      it("close the burst they cover; earlier firings are late, even after a newer burst opens", async () => {
        const k = key();
        const g1 = record(await s.claimFold(k, id(), "ops", iso(T0))).generation;
        const closed = await resolve(k, T0 + 10);
        assert.equal(closed?.kind === "close" && closed.fold.generation, g1);
        assert.equal(await s.getFold(k), undefined);
        assert.deepEqual(await s.claimFold(k, id(), "ops", iso(T0 + 5)), { role: "late", closedAt: iso(T0 + 10) });
        assert.equal(await s.getFold(k), undefined, "a late firing opens nothing");
        const next = await s.claimFold(k, id(), "ops", iso(T0 + 11));
        assert.equal(next.role, "first");
        assert.notEqual(record(next).generation, g1);
        assert.deepEqual(
          await s.claimFold(k, id(), "ops", iso(T0 + 9)),
          { role: "late", closedAt: iso(T0 + 10) },
          "the resolve's mark outlives the newer burst",
        );
        assert.equal((await s.getFold(k))?.count, 1, "the late firing did not join the newer burst");
      });

      it("with nothing open still mark the monitor; an older resolve never lowers the mark or closes a newer burst", async () => {
        const k = key();
        assert.deepEqual(await resolve(k, T0 + 10), { kind: "none" });
        assert.deepEqual(await resolve(k, T0 + 5), { kind: "none" });
        assert.equal(
          (await s.claimFold(k, id(), "ops", iso(T0 + 9))).role,
          "late",
          "the mark stayed at the newer resolve",
        );
        const open = await s.claimFold(k, id(), "ops", iso(T0 + 20));
        assert.equal(open.role, "first");
        assert.deepEqual(await resolve(k, T0 + 15), { kind: "stale" });
        assert.equal((await s.getFold(k))?.generation, record(open).generation, "the newer burst stays open");
        assert.deepEqual(await s.claimFold(k, id(), "ops", iso(T0 + 12)), { role: "late", closedAt: iso(T0 + 15) });
      });

      it("apply once, under the delivery's lease; a retry returns the stored target and touches no newer burst", async () => {
        const k = key();
        await s.claimFold(k, id(), "ops", iso(T0));
        const a = id();
        await s.acquire(a, "ops", { owner: "r1", seq: 0, leaseMs: LEASE });
        const first = await s.resolveFold(k, a, "ops", "r1", iso(T0 + 10));
        assert.equal(first?.kind, "close");
        const g2 = record(await s.claimFold(k, id(), "ops", iso(T0 + 20))).generation;
        assert.deepEqual(await s.resolveFold(k, a, "ops", "r1", iso(T0 + 10)), first, "the retry's stored target");
        assert.deepEqual((await s.getDelivery(a, "ops")).resolve, first);
        assert.equal(await s.resolveFold(k, a, "ops", "r2", iso(T0 + 10)), undefined, "not the lease holder");
        assert.equal(await s.resolveFold(k, id(), "ops", "r1", iso(T0 + 30)), undefined, "no lease at all");
        assert.equal((await s.getFold(k))?.generation, g2, "the newer burst is untouched");
        assert.equal((await s.claimFold(k, id(), "ops", iso(T0 + 25))).role, "repeat", "and its mark is not raised");
      });

      it("are atomic with concurrent firings: each earlier firing either joined the closed burst or is late", async () => {
        const k = key();
        const g1 = record(await s.claimFold(k, id(), "ops", iso(T0))).generation;
        const [target, ...claims] = await Promise.all([
          resolve(k, T0 + 10),
          ...Array.from({ length: 6 }, () => s.claimFold(k, id(), "ops", iso(T0 + 5))),
        ]);
        assert.equal(target?.kind === "close" && target.fold.generation, g1);
        const joined = claims.filter((c) => c.role === "repeat");
        assert.ok(joined.every((c) => record(c).generation === g1));
        assert.equal(joined.length + claims.filter((c) => c.role === "late").length, 6, "none opened a burst");
        assert.equal(target?.kind === "close" && target.fold.count, 1 + joined.length, "the closed burst counts them");
        assert.equal(await s.getFold(k), undefined);
      });
    });

    it("records channel health per team and channel", async () => {
      const ch = `ch-${randomBytes(3).toString("hex")}`;
      assert.equal(await s.getHealth("acme", ch), undefined);
      await s.markUnhealthy("acme", ch, { reason: "slack 403 invalid_token", at: iso(T0) });
      assert.deepEqual(await s.getHealth("acme", ch), {
        status: "unhealthy",
        reason: "slack 403 invalid_token",
        at: iso(T0),
      });
      assert.equal(await s.getHealth("globex", ch), undefined);
      await s.markHealthy("acme", ch);
      assert.equal(await s.getHealth("acme", ch), undefined);
    });
  });
}

contract("memory", async (now) => new MemoryRouterState(now));

if (endpoint) {
  const config = { endpoint, region: "us-east-2", credentials: { accessKeyId: "local", secretAccessKey: "local" } };
  const table = `alert-state-${randomBytes(4).toString("hex")}`;
  let created: Promise<void> | undefined;
  contract("DynamoDB Local", async (now) => {
    created ??= createStateTable(new DynamoDBClient(config), table).then(() => undefined);
    await created;
    return new DynamoRouterState(documentClient(config), table, now);
  });
}
