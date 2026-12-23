// Delivery ownership across invocations: one run per (alert, channel) step,
// duplicate and superseded copies doing nothing, lost completion writes
// re-delivering at least once, durable retry limits, Retry-After beyond SQS's
// delay cap, the job age limit, and no destination text in any output.
import assert from "node:assert/strict";
import type { SQSEvent } from "aws-lambda";
import { LEASE_MS } from "../../src/alerts/dispatch.js";
import { MAX_ATTEMPTS, MAX_JOB_AGE_MS, type DeliveryJob } from "../../src/alerts/retry.js";
import { alertId } from "../../src/alerts/types.js";
import type { Logger } from "../../src/log.js";
import { newSigningKey, packWebhookSecret, signatureHeaders } from "../../src/secrets/webhook-secret.js";
import { DISCORD_A, HOOK_A, SLACK_A, alert, harness, json, ok, redeliver, sqsEvent } from "./support.js";

const teams = {
  acme: {
    channels: {
      ops: { type: "discord" as const, url: DISCORD_A },
      eng: { type: "slack" as const, url: SLACK_A },
      siem: { type: "webhook" as const, url: HOOK_A },
    },
    monitors: { "big-transfer": ["ops", "eng", "siem"], hook: ["siem"] },
  },
};
const T0 = Date.parse("2026-12-01T12:00:00Z");

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const jobEvent = (...jobs: DeliveryJob[]): SQSEvent => ({
  Records: jobs.map((j, i) => ({ messageId: `j${i}`, body: JSON.stringify(j) }) as SQSEvent["Records"][0]),
});

function capture(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    logger: {
      info: (msg, fields) => void lines.push(JSON.stringify({ msg, ...fields })),
      error: (msg, fields) => void lines.push(JSON.stringify({ msg, ...fields })),
    },
  };
}

describe("delivery ownership", () => {
  it("signs a webhook channel's firing and resolve, at the channel's URL, with the key stored beside it", async () => {
    const key = newSigningKey();
    const h = await harness({
      teams: {
        acme: {
          channels: { siem: { type: "webhook", url: packWebhookSecret(HOOK_A, key) } },
          monitors: { hook: ["siem"] },
        },
      },
    });
    h.http.route(HOOK_A, ok);
    await h.router(sqsEvent(alert({ monitor: "hook" })));
    await h.router(sqsEvent(alert({ monitor: "hook", resolved: true, tx_hash: "0x" + "9".repeat(64) })));
    const calls = h.http.to(HOOK_A);
    assert.equal(calls.length, 2);
    for (const c of calls) {
      assert.equal(c.url, HOOK_A);
      const seconds = Number(c.headers["x-dalmatian-timestamp"]);
      assert.deepEqual(
        signatureHeaders(key, JSON.stringify(c.body), seconds * 1000)["x-dalmatian-signature"],
        c.headers["x-dalmatian-signature"],
      );
    }
  });

  it("two invocations with independent lanes running the same record deliver each channel once", async () => {
    const h = await harness({ teams });
    const gate = deferred();
    h.http
      .route(DISCORD_A, async () => {
        await gate.promise;
        return json(200, { id: "m1" });
      })
      .route(SLACK_A, async () => {
        await gate.promise;
        return ok();
      })
      .route(HOOK_A, async () => {
        await gate.promise;
        return ok();
      });
    const e = sqsEvent(alert());
    const first = h.router(e);
    await new Promise((r) => setTimeout(r, 10));
    const second = h.router(redeliver(e));
    await new Promise((r) => setTimeout(r, 10));
    gate.resolve();
    const results = await Promise.all([first, second]);
    assert.deepEqual(
      results.map((r) => r.batchItemFailures),
      [[], []],
    );
    assert.equal(h.http.to(DISCORD_A).length, 1);
    assert.equal(h.http.to(SLACK_A).length, 1);
    assert.equal(h.http.to(HOOK_A).length, 1);
    assert.equal(h.retry.sent.length, 0);
  });

  it("duplicate copies of a retry job make one request; a copy after the step moved does nothing", async () => {
    const h = await harness({ teams });
    let fail = true;
    h.http
      .discordOk(DISCORD_A)
      .route(HOOK_A, ok)
      .route(SLACK_A, () => (fail ? json(503, {}) : ok()));
    await h.router(sqsEvent(alert()));
    const [{ job }] = h.retry.sent.splice(0);
    assert.equal(job.seq, 1);
    assert.equal(job.job_id, `${job.alert_id}:eng:1`);
    fail = false;
    const res = await h.retryHandler(jobEvent(job, job));
    assert.deepEqual(res.batchItemFailures, []);
    assert.equal(h.http.to(SLACK_A).length, 2, "the router's attempt and one retry");
    await h.retryHandler(jobEvent(job));
    assert.equal(h.http.to(SLACK_A).length, 2, "the delivery is done");
    assert.equal(h.retry.sent.length, 0);
  });

  it("duplicate failing jobs cannot fork the chain or dead-letter twice", async () => {
    const h = await harness({ teams });
    h.http
      .discordOk(DISCORD_A)
      .route(HOOK_A, ok)
      .route(SLACK_A, () => json(503, {}));
    await h.router(sqsEvent(alert()));
    for (let i = 0; i < 10; i++) {
      const jobs = h.retry.sent.splice(0).map((s) => s.job);
      if (jobs.length === 0) break;
      // Every job delivered twice, as an SQS standard queue may.
      await h.retryHandler(jobEvent(...jobs, ...jobs));
    }
    assert.equal(h.deadLetters.letters.length, 1);
    assert.equal(h.http.to(SLACK_A).length, 8, "MAX_ATTEMPTS requests, not more");
  });

  it("a router record redelivered after another channel's enqueue failed re-runs only that channel", async () => {
    const h = await harness({ teams });
    h.http
      .discordOk(DISCORD_A)
      .route(HOOK_A, () => json(503, {}))
      .route(SLACK_A, () => json(503, {}));
    const send = h.retry.send.bind(h.retry);
    let refused = false;
    h.retry.send = async (job, delay) => {
      if (job.channel === "siem" && !refused) {
        refused = true;
        throw new Error("SQS unavailable");
      }
      return send(job, delay);
    };
    const e = sqsEvent(alert());
    const res = await h.router(e);
    assert.equal(res.batchItemFailures.length, 1, "the record fails for the unqueued channel");
    assert.deepEqual(
      h.retry.sent.map((s) => s.job.channel),
      ["eng"],
    );
    await h.router(redeliver(e));
    assert.deepEqual(h.retry.sent.map((s) => s.job.channel).sort(), ["eng", "siem"], "eng's chain is not forked");
    assert.equal(h.http.to(SLACK_A).length, 1);
    assert.equal(h.http.to(HOOK_A).length, 2);
    assert.equal(h.http.to(DISCORD_A).length, 1);
  });

  it("a job for a step not yet committed is offered again later, without a request", async () => {
    const h = await harness({ teams });
    h.http.route("https://", ok);
    const e = alert({ monitor: "hook" });
    const job: DeliveryJob = {
      schema: "lookout.delivery.v1",
      job_id: `${alertId(e)}:siem:1`,
      alert_id: alertId(e),
      envelope: e,
      channel: "siem",
      seq: 1,
      attempt: 1,
      first_failed_at: "2026-12-01T12:00:00.000Z",
      last_error: "webhook 503",
    };
    const res = await h.retryHandler(jobEvent(job));
    assert.deepEqual(res.batchItemFailures, [{ itemIdentifier: "j0" }]);
    assert.equal(h.http.calls.length, 0);
  });

  it("a completion write lost after the provider accepted re-delivers once, with the same event id", async () => {
    const h = await harness({ teams });
    h.http.route(HOOK_A, ok);
    const e = sqsEvent(alert({ monitor: "hook" }));
    h.state.failSettle.push(new Error("DynamoDB unavailable"));
    const res = await h.router(e);
    assert.equal(res.batchItemFailures.length, 1, "SQS redelivers the record");
    await h.router(redeliver(e));
    await h.router(redeliver(e));
    const posts = h.http.to(HOOK_A);
    assert.equal(posts.length, 2, "at least once: the redelivery sends again, then the delivery is done");
    assert.equal(posts[0].headers["x-dalmatian-event-id"], posts[1].headers["x-dalmatian-event-id"]);
    assert.equal(posts[0].body.id, posts[1].body.id);
  });

  it("a crashed run's lease holds the step until it expires", async () => {
    let now = T0;
    const h = await harness({ teams, now: () => now });
    h.http.route(HOOK_A, ok);
    const e = alert({ monitor: "hook" });
    // A run that took the lease and then died without releasing it.
    await h.state.acquire(alertId(e), "siem", { owner: "crashed", seq: 0, leaseMs: LEASE_MS });
    await h.router(sqsEvent(e));
    assert.equal(h.http.to(HOOK_A).length, 0, "held: the step is someone else's");
    now += LEASE_MS + 1;
    await h.router(sqsEvent(e));
    assert.equal(h.http.to(HOOK_A).length, 0, "a different event for the same alert is a duplicate");
    const res = await h.retryHandler(
      jobEvent({
        schema: "lookout.delivery.v1",
        job_id: `${alertId(e)}:siem:0`,
        alert_id: alertId(e),
        envelope: e,
        channel: "siem",
        seq: 1,
        attempt: 0,
        first_failed_at: "2026-12-01T12:00:00.000Z",
        last_error: "",
      }),
    );
    assert.equal(res.batchItemFailures.length, 1, "seq 1 is early while the record is at step 0");
  });

  it("honours a Retry-After longer than SQS's 900 s delay cap, across fresh workers, without counting attempts", async () => {
    let now = T0;
    const h = await harness({ teams, now: () => now });
    let limited = true;
    h.http.route(HOOK_A, () => (limited ? json(429, {}, { "retry-after": "3600" }) : ok()));
    await h.router(sqsEvent(alert({ monitor: "hook" })));
    assert.equal(h.retry.sent[0].delaySeconds, 900);
    assert.equal(h.retry.sent[0].job.attempt, 1);
    now += 900_000;
    await h.runRetries();
    assert.equal(h.http.to(HOOK_A).length, 1, "a fresh worker still waits");
    assert.equal(h.retry.sent[0].delaySeconds, 900);
    assert.equal(h.retry.sent[0].job.attempt, 1, "a deferral is not an attempt");
    now += 900_000 * 3;
    limited = false;
    await h.runRetries();
    assert.equal(h.http.to(HOOK_A).length, 2);
    assert.equal(h.retry.sent.length, 0);
  });

  it("counts a Retry-After from the response's arrival, not the request's start", async () => {
    let now = T0;
    const h = await harness({ teams, now: () => now });
    let limited = true;
    h.http.route(HOOK_A, () => {
      if (!limited) return ok();
      now += 60_000; // a slow response
      return json(429, {}, { "retry-after": "910" });
    });
    await h.router(sqsEvent(alert({ monitor: "hook" })));
    limited = false;
    now = T0 + 60_000 + 900_000;
    await h.runRetries();
    assert.equal(h.http.to(HOOK_A).length, 1, "900 s after the response is still inside its 910 s");
    now = T0 + 60_000 + 910_000;
    await h.runRetries();
    assert.equal(h.http.to(HOOK_A).length, 2);
  });

  it("a dead letter published before its terminal write failed is published again, without another request", async () => {
    const h = await harness({ teams });
    h.http.route(HOOK_A, () => json(403, {}));
    const e = sqsEvent(alert({ monitor: "hook" }));
    h.state.failSettle.push(new Error("DynamoDB unavailable"));
    const res = await h.router(e);
    assert.equal(res.batchItemFailures.length, 1, "SQS redelivers the record");
    assert.equal(h.deadLetters.letters.length, 1);
    await h.router(redeliver(e));
    await h.router(redeliver(e));
    assert.equal(h.http.to(HOOK_A).length, 1, "the destination is not asked again");
    const [first, again] = h.deadLetters.letters;
    assert.equal(h.deadLetters.letters.length, 2, "published again once, then the delivery is dead");
    assert.deepEqual(again, first, "the same letter: id, reason, attempt and time");
    assert.equal(first.reason, "rejected");
    const id = alertId(alert({ monitor: "hook" }));
    assert.equal((await h.state.getDelivery(id, "siem")).status, "dead");
  });

  it("dead-letters a delivery older than the job age limit, however few attempts it made", async () => {
    let now = T0;
    const h = await harness({ teams, now: () => now });
    h.http.route(HOOK_A, () => json(429, {}, { "retry-after": "900" }));
    await h.router(sqsEvent(alert({ monitor: "hook" })));
    now += MAX_JOB_AGE_MS + 1;
    await h.runRetries();
    assert.equal(h.http.to(HOOK_A).length, 1);
    assert.equal(h.deadLetters.letters.length, 1);
    assert.equal(h.deadLetters.letters[0].reason, "expired");
  });
});

describe("destination text never leaves the sink", () => {
  const token = "acme-token";
  const echo = (url: string) => `UPSTREAM-ECHO ${url} (${url.split("/").pop()})`;

  it("response bodies quoting the URL reach no job, dead letter, log line or alarm", async () => {
    const { logger, lines } = capture();
    const h = await harness({ teams, logger });
    h.http
      .route(DISCORD_A, () => json(400, { message: echo(DISCORD_A), code: echo(DISCORD_A) }))
      .route(SLACK_A, () => new Response(echo(SLACK_A), { status: 503 }))
      .route(HOOK_A, () => new Response(echo(HOOK_A), { status: 403 }));
    await h.router(sqsEvent(alert()));
    const out = JSON.stringify({
      jobs: h.retry.sent,
      letters: h.deadLetters.letters,
      alarms: h.opsAlarm.raised,
      lines,
    });
    for (const secret of [token, "hooks.acme.example", "UPSTREAM-ECHO"]) assert.ok(!out.includes(secret), secret);
    assert.deepEqual(h.deadLetters.letters.map((l) => l.job.last_error).sort(), ["discord POST 400", "webhook 403"]);
    assert.deepEqual(
      h.retry.sent.map((s) => s.job.last_error),
      ["slack 503"],
    );
  });

  // The delivery-gave-up alarm's metric filter (infra/alarms.tf) reads msg, type, reason and error from this line.
  it("a dead letter's log line carries the fields the delivery-gave-up alarm matches", async () => {
    const { logger, lines } = capture();
    const h = await harness({ teams, logger });
    h.http
      .route(DISCORD_A, () => json(400, { code: 50035 }))
      .route(SLACK_A, () => new Response("ok"))
      .route(HOOK_A, () => new Response(null, { status: 403 }));
    await h.router(sqsEvent(alert()));
    const seen = lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.msg === "delivery dead-lettered")
      .map(({ type, reason, error }) => ({ type, reason, error }))
      .sort((a, b) => String(a.type).localeCompare(String(b.type)));
    assert.deepEqual(seen, [
      { type: "discord", reason: "rejected", error: "discord POST 400 code 50035" },
      { type: "webhook", reason: "rejected", error: "webhook 403" },
    ]);
  });

  it("an undecryptable channel secret exhausts with the error the alarm matches", async () => {
    const { logger, lines } = capture();
    const h = await harness({ teams, logger });
    h.teams.acme.channels.siem.secret = "not-a-ciphertext";
    await h.router(sqsEvent(alert({ monitor: "hook" })));
    for (let i = 1; i < MAX_ATTEMPTS; i++) await h.runRetries();
    const line = lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((l) => l.msg === "delivery dead-lettered");
    assert.equal(line?.reason, "exhausted");
    assert.equal(line?.error, "channel secret could not be decrypted");
  });

  it("a malformed envelope is logged by its errors, size and hash, never its body", async () => {
    const { logger, lines } = capture();
    const h = await harness({ teams, logger });
    await h.router(sqsEvent({ ...alert(), summary: "", note: "https://hooks.slack.com/services/T/B/leaked" }));
    const out = JSON.stringify({ lines, alarms: h.opsAlarm.raised });
    assert.ok(!out.includes("leaked"));
    const line = JSON.parse(lines.find((l) => l.includes("malformed envelope"))!);
    assert.match(line.sha256, /^[0-9a-f]{64}$/);
    assert.equal(typeof line.bytes, "number");
  });
});
