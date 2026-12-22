// Cross-team isolation: one team's 429s, slow webhook or broken secret must not
// stall or leak into another team's deliveries. acme and globex use the same
// monitor and channel names on purpose.
import assert from "node:assert/strict";
import { DestinationLanes } from "../../src/alerts/lanes.js";
import { HOOK_A, HOOK_G, SLACK_A, SLACK_G, TX, alert, harness, json, ok, sqsEvent } from "./support.js";

const teams = {
  acme: {
    channels: { eng: { type: "slack" as const, url: SLACK_A }, siem: { type: "webhook" as const, url: HOOK_A } },
    monitors: { "big-transfer": ["eng", "siem"] },
  },
  globex: {
    channels: { eng: { type: "slack" as const, url: SLACK_G }, siem: { type: "webhook" as const, url: HOOK_G } },
    monitors: { "big-transfer": ["eng", "siem"] },
  },
};
const A = (n: number) => alert({ team_id: "acme", tx_hash: TX(n) });
const G = (n: number) => alert({ team_id: "globex", tx_hash: TX(n) });

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const within = <T>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`timed out: ${what}`)), ms))]);

describe("cross-team isolation", () => {
  it("one team's 429 does not delay another's, and holds off only its own destination", async () => {
    const h = await harness({ teams });
    // Webhook channels get every event (Slack folds repeats), so counts are exact.
    h.http.route(HOOK_A, () => json(429, {}, { "retry-after": "60" }));
    h.http.route(HOOK_G, ok).route(SLACK_A, ok).route(SLACK_G, ok);
    const res = await h.router(sqsEvent(A(1), G(1), A(2), G(2), A(3), G(3)));
    assert.deepEqual(res.batchItemFailures, []);
    assert.equal(h.http.to(HOOK_G).length, 3, "globex webhook got every alert");
    assert.equal(h.http.to(HOOK_A).length, 1, "after the 429, acme's webhook is held off: no further requests");
    assert.equal(h.http.to(SLACK_A).length, 2, "acme's other channel unaffected (first + folded repeat at 2)");
    assert.equal(h.sleeps.length, 0, "a long Retry-After is never waited out inline");
    const queued = h.retry.sent.map((s) => [s.job.envelope.team_id, s.job.channel]);
    assert.deepEqual(queued, [
      ["acme", "siem"],
      ["acme", "siem"],
      ["acme", "siem"],
    ]);
    assert.ok(h.retry.sent.every((s) => s.delaySeconds >= 59));
  });

  it("a hung webhook holds only its own lane: other teams deliver while it hangs", async () => {
    const h = await harness({ teams });
    const release = deferred();
    const globexDelivered = deferred();
    let globexCalls = 0;
    h.http.route(HOOK_A, async () => {
      await release.promise;
      return ok();
    });
    h.http.route(SLACK_A, ok).route(SLACK_G, ok);
    h.http.route(HOOK_G, () => {
      if (++globexCalls === 2) globexDelivered.resolve();
      return ok();
    });
    const run = h.router(sqsEvent(A(1), A(2), G(1), G(2)));
    await within(globexDelivered.promise, 2000, "globex delivered while acme's webhook hangs");
    assert.equal(h.http.to(HOOK_A).length, 1, "acme's second alert waits in acme's lane, not ahead of globex");
    release.resolve();
    const res = await run;
    assert.deepEqual(res.batchItemFailures, []);
    assert.equal(h.http.to(HOOK_A).length, 2);
  });

  it("never sends one team's alert to another team's channel", async () => {
    const h = await harness({ teams });
    h.http.route(SLACK_A, ok).route(SLACK_G, ok).route(HOOK_A, ok).route(HOOK_G, ok);
    await h.router(sqsEvent(A(1), G(1), G(2)));
    assert.ok(h.http.to(HOOK_A).every((c) => c.body.team === "acme"));
    assert.ok(h.http.to(HOOK_G).every((c) => c.body.team === "globex"));
    assert.equal(h.http.to(HOOK_G).length, 2);
    assert.equal(h.historyOf("acme").length, 1);
    assert.equal(h.historyOf("globex").length, 2);
  });

  it("a secret copied to another team's channel fails to decrypt instead of delivering", async () => {
    const h = await harness({ teams });
    h.http.route("https://", ok);
    // globex's eng channel now holds acme's ciphertext (bound to acme/eng).
    h.teams.globex.channels.eng.secret = h.teams.acme.channels.eng.secret;
    await h.router(sqsEvent(G(1)));
    assert.equal(h.http.to(SLACK_A).length, 0, "acme's URL never used for globex");
    assert.equal(h.retry.sent.length, 1);
    assert.equal(h.retry.sent[0].job.last_error, "channel secret could not be decrypted");
  });
});

describe("DestinationLanes", () => {
  it("runs one request per destination at a time, destinations in parallel, under the global cap", async () => {
    const lanes = new DestinationLanes({ perDestination: 1, global: 3 });
    const inflight = new Map<string, number>();
    let maxPerDest = 0;
    let maxTotal = 0;
    let total = 0;
    const work = (dest: string) =>
      lanes.run(dest, async () => {
        inflight.set(dest, (inflight.get(dest) ?? 0) + 1);
        total += 1;
        maxPerDest = Math.max(maxPerDest, inflight.get(dest)!);
        maxTotal = Math.max(maxTotal, total);
        await new Promise((r) => setTimeout(r, 5));
        inflight.set(dest, inflight.get(dest)! - 1);
        total -= 1;
      });
    await Promise.all(["a", "a", "a", "b", "b", "c", "d", "e"].map(work));
    assert.equal(maxPerDest, 1);
    assert.equal(maxTotal, 3);
  });

  it("keeps order within a destination", async () => {
    const lanes = new DestinationLanes({ perDestination: 1, global: 4 });
    const order: number[] = [];
    await Promise.all(
      [0, 1, 2, 3, 4].map((i) =>
        lanes.run("a", async () => {
          await new Promise((r) => setTimeout(r, 5 - i));
          order.push(i);
        }),
      ),
    );
    assert.deepEqual(order, [0, 1, 2, 3, 4]);
  });

  it("a queued destination does not hold global slots", async () => {
    const lanes = new DestinationLanes({ perDestination: 1, global: 2 });
    const gate = deferred();
    const blocked = [
      lanes.run("a", () => gate.promise),
      lanes.run("a", async () => {}),
      lanes.run("a", async () => {}),
    ];
    // With "a" holding one global slot and two more queued in its lane, "b" still runs.
    await within(
      lanes.run("b", async () => "ran"),
      500,
      "b runs while a is backed up",
    );
    gate.resolve();
    await Promise.all(blocked);
  });

  it("backoff only extends and expires with the clock", () => {
    let now = 1000;
    const lanes = new DestinationLanes(undefined, () => now);
    lanes.backoff("a", 5000);
    lanes.backoff("a", 1000);
    assert.equal(lanes.remaining("a"), 5000);
    assert.equal(lanes.remaining("b"), 0);
    now += 6000;
    assert.equal(lanes.remaining("a"), 0);
  });
});
