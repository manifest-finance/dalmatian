// The router end to end with in-memory stores: dedupe, history before delivery,
// channel lookup at delivery time, secrets decrypted only at delivery,
// partial-batch failures, retry and dead-letter routing.
import assert from "node:assert/strict";
import { MAX_ATTEMPTS } from "../../src/alerts/retry.js";
import { alertId } from "../../src/alerts/types.js";
import { DISCORD_A, HOOK_A, SLACK_A, TX, alert, harness, json, ok, redeliver, sqsEvent } from "./support.js";

const acme = {
  acme: {
    channels: {
      ops: { type: "discord" as const, url: DISCORD_A },
      eng: { type: "slack" as const, url: SLACK_A },
      siem: { type: "webhook" as const, url: HOOK_A },
    },
    monitors: { "big-transfer": ["ops", "eng", "siem"], quiet: [] as string[] },
  },
};

describe("alert router", () => {
  it("records history, then delivers to every channel the monitor names", async () => {
    const h = await harness({ teams: acme });
    h.http.discordOk(DISCORD_A).route(SLACK_A, ok).route(HOOK_A, ok);
    const res = await h.router(sqsEvent(alert()));
    assert.deepEqual(res.batchItemFailures, []);
    assert.equal(h.historyOf("acme").length, 1);
    assert.equal(h.http.to(DISCORD_A).length, 1);
    assert.equal(h.http.to(SLACK_A).length, 1);
    assert.equal(h.http.to(HOOK_A).length, 1);
    const payload = h.http.to(HOOK_A)[0].body;
    assert.equal(payload.event, "alert");
    assert.equal(payload.team, "acme");
    assert.equal(payload.severity, "HIGH");
  });

  it("writes history before the first delivery request", async () => {
    const h = await harness({ teams: acme });
    let seenAtDelivery = -1;
    const check = () => {
      seenAtDelivery = h.historyOf("acme").length;
      return ok();
    };
    h.http.route(DISCORD_A, () => {
      seenAtDelivery = h.historyOf("acme").length;
      return json(200, { id: "m1" });
    });
    h.http.route(SLACK_A, check).route(HOOK_A, check);
    await h.router(sqsEvent(alert()));
    assert.equal(seenAtDelivery, 1);
  });

  it("records history even when every channel fails", async () => {
    const h = await harness({ teams: acme });
    h.http.route("https://", () => json(503, {}));
    const res = await h.router(sqsEvent(alert()));
    assert.deepEqual(res.batchItemFailures, []);
    assert.equal(h.historyOf("acme").length, 1);
    assert.equal(h.retry.sent.length, 3);
  });

  describe("dedupe", () => {
    it("drops a second event for the same (team, monitor, tx, log_index)", async () => {
      const h = await harness({ teams: acme });
      h.http.discordOk(DISCORD_A).route(SLACK_A, ok).route(HOOK_A, ok);
      await h.router(sqsEvent(alert()));
      // The engine emits the same match again (a restart replaying blocks): new event id.
      await h.router(sqsEvent(alert({ occurred_at: "2026-12-01T12:00:05.000Z" })));
      assert.equal(h.historyOf("acme").length, 1);
      assert.equal(h.http.calls.length, 3);
    });

    it("drops a duplicate within one batch", async () => {
      const h = await harness({ teams: acme });
      h.http.discordOk(DISCORD_A).route(SLACK_A, ok).route(HOOK_A, ok);
      await h.router(sqsEvent(alert(), alert()));
      assert.equal(h.historyOf("acme").length, 1);
      assert.equal(h.http.calls.length, 3);
    });

    it("treats a different log index, tx, monitor or team as a new alert", async () => {
      const h = await harness({
        teams: {
          ...acme,
          globex: { channels: { siem: { type: "webhook", url: HOOK_A } }, monitors: { "big-transfer": ["siem"] } },
        },
      });
      h.http.discordOk(DISCORD_A).route(SLACK_A, ok).route(HOOK_A, ok);
      await h.router(
        sqsEvent(
          alert(),
          alert({ log_index: 1 }),
          alert({ tx_hash: TX(2) }),
          alert({ monitor: "quiet" }),
          alert({ team_id: "globex" }),
        ),
      );
      assert.equal(h.historyOf("acme").length, 4);
      assert.equal(h.historyOf("globex").length, 1);
    });

    it("is idempotent for a redelivered record: resumes, never repeats a done channel", async () => {
      const h = await harness({ teams: acme });
      h.http.discordOk(DISCORD_A).route(SLACK_A, ok);
      // The webhook's queueing fails once (simulated by the retry queue throwing).
      h.http.route(HOOK_A, () => json(503, {}));
      const send = h.retry.send.bind(h.retry);
      let fail = true;
      h.retry.send = async (job, delay) => {
        if (fail) {
          fail = false;
          throw new Error("SQS unavailable");
        }
        return send(job, delay);
      };
      const first = sqsEvent(alert());
      const res = await h.router(first);
      assert.equal(res.batchItemFailures.length, 1, "record fails so SQS redelivers it");
      h.http.route(HOOK_A, ok);
      const again = await h.router(redeliver(first));
      assert.deepEqual(again.batchItemFailures, []);
      assert.equal(h.historyOf("acme").length, 1);
      assert.equal(h.http.to(DISCORD_A).length, 1, "discord not posted twice");
      assert.equal(h.http.to(SLACK_A).length, 1, "slack not posted twice");
      assert.equal(h.http.to(HOOK_A).length, 2, "webhook attempted again");
    });
  });

  it("looks channels up at delivery time: a channel added, rotated or removed applies to the next alert", async () => {
    const h = await harness({ teams: acme });
    h.http.discordOk("https://discord.com").route(SLACK_A, ok).route(HOOK_A, ok);
    await h.router(sqsEvent(alert()));
    const rotated = "https://discord.com/api/webhooks/333/rotated-token";
    h.teams.acme.channels.ops.secret = await h.cipher.encrypt(rotated, { team: "acme", channel: "ops" });
    h.teams.acme.monitors["big-transfer"] = ["ops"];
    await h.router(sqsEvent(alert({ tx_hash: TX(9) })));
    assert.equal(h.http.to(rotated).length, 1);
    assert.equal(h.http.to(SLACK_A).length, 1, "removed channel not delivered");
  });

  it("decrypts each secret only at delivery, with its own team and channel as context", async () => {
    const h = await harness({ teams: acme });
    h.http.discordOk(DISCORD_A).route(SLACK_A, ok).route(HOOK_A, ok);
    await h.router(sqsEvent(alert({ monitor: "quiet" })));
    assert.equal(h.decrypts.length, 0, "no channels, no decrypts");
    await h.router(sqsEvent(alert()));
    assert.deepEqual(h.decrypts.map((c) => `${c.team}/${c.channel}`).sort(), ["acme/eng", "acme/ops", "acme/siem"]);
  });

  it("records but does not deliver an alert whose monitor was deleted", async () => {
    const h = await harness({ teams: acme });
    await h.router(sqsEvent(alert({ monitor: "deleted" })));
    assert.equal(h.historyOf("acme").length, 1);
    assert.equal(h.http.calls.length, 0);
  });

  it("raises an ops alarm for a malformed envelope and does not retry it", async () => {
    const h = await harness({ teams: acme });
    const e = sqsEvent({ ...alert(), tier: "page" });
    e.Records.push({ messageId: "raw", body: "not json" } as (typeof e.Records)[0]);
    const res = await h.router(e);
    assert.deepEqual(res.batchItemFailures, []);
    assert.equal(h.opsAlarm.raised.length, 2);
    assert.equal(h.opsAlarm.raised[0].id, "malformed-envelope");
    assert.equal(h.history.alerts.size, 0);
  });

  it("fails only the record whose pre-delivery step failed (partial batch)", async () => {
    const h = await harness({ teams: acme });
    h.http.discordOk(DISCORD_A).route(SLACK_A, ok).route(HOOK_A, ok);
    const record = h.history.record.bind(h.history);
    h.history.record = async (team, a) => {
      if ((a as { log_index?: number }).log_index === 7) throw new Error("throttled");
      return record(team, a);
    };
    const e = sqsEvent(alert(), alert({ log_index: 7 }), alert({ log_index: 8 }));
    const res = await h.router(e);
    assert.deepEqual(res.batchItemFailures, [{ itemIdentifier: e.Records[1].messageId }]);
    assert.equal(h.historyOf("acme").length, 2);
  });

  it("records nothing for a deleted team, but records for a deleted monitor and when the lookup fails", async () => {
    const h = await harness({ teams: acme });
    h.channels.deleted.add("gone");
    const res = await h.router(sqsEvent(alert({ team_id: "gone" }), alert({ monitor: "pruned" })));
    assert.deepEqual(res.batchItemFailures, []);
    assert.equal(h.historyOf("gone").length, 0);
    assert.equal(h.historyOf("acme").length, 1);
    assert.equal(h.http.calls.length, 0);
    for (const method of ["monitorChannels", "teamDeleted"] as const) {
      const f = await harness({ teams: acme });
      Object.assign(f.channels, { [method]: () => Promise.reject(new Error("throttled")) });
      const e = sqsEvent(alert({ monitor: "pruned" }));
      assert.deepEqual((await f.router(e)).batchItemFailures, [{ itemIdentifier: e.Records[0].messageId }]);
      assert.equal(f.historyOf("acme").length, 1);
    }
  });

  it("defers deliveries to the retry queue when the invocation is out of time", async () => {
    const h = await harness({ teams: acme });
    h.http.discordOk(DISCORD_A).route(SLACK_A, ok).route(HOOK_A, ok);
    const res = await h.router(sqsEvent(alert()), { getRemainingTimeInMillis: () => 1000 });
    assert.deepEqual(res.batchItemFailures, []);
    assert.equal(h.http.calls.length, 0);
    assert.equal(h.historyOf("acme").length, 1, "history still written");
    assert.deepEqual(h.retry.sent.map((s) => [s.job.channel, s.job.attempt, s.delaySeconds]).sort(), [
      ["eng", 0, 1],
      ["ops", 0, 1],
      ["siem", 0, 1],
    ]);
  });

  describe("failed delivery", () => {
    it("queues a retry job for the failing channel only, delayed by Retry-After", async () => {
      const h = await harness({ teams: acme });
      h.http
        .discordOk(DISCORD_A)
        .route(HOOK_A, ok)
        .route(SLACK_A, () => json(429, {}, { "retry-after": "120" }));
      await h.router(sqsEvent(alert()));
      assert.equal(h.retry.sent.length, 1);
      const { job, delaySeconds } = h.retry.sent[0];
      assert.equal(job.schema, "lookout.delivery.v1");
      assert.equal(job.channel, "eng");
      assert.equal(job.attempt, 1);
      assert.equal(job.alert_id, alertId(alert()));
      assert.equal(delaySeconds, 120);
      assert.ok(!JSON.stringify(job).includes("acme-token"), "job carries no secret");
    });

    it("retries from the queue until delivered", async () => {
      const h = await harness({ teams: acme });
      h.http
        .discordOk(DISCORD_A)
        .route(HOOK_A, ok)
        .route(SLACK_A, (_c, n) => (n === 1 ? json(500, {}) : ok()));
      await h.router(sqsEvent(alert()));
      assert.equal(h.retry.sent.length, 1);
      const res = await h.runRetries();
      assert.deepEqual(res.batchItemFailures, []);
      assert.equal(h.retry.sent.length, 0);
      assert.equal(h.http.to(SLACK_A).length, 2);
      assert.equal(h.http.to(DISCORD_A).length, 1, "other channels untouched by the retry");
    });

    it("dead-letters after MAX_ATTEMPTS without paging for one customer's destination", async () => {
      const h = await harness({ teams: acme });
      h.http
        .discordOk(DISCORD_A)
        .route(HOOK_A, ok)
        .route(SLACK_A, () => json(503, {}));
      await h.router(sqsEvent(alert()));
      for (let i = 1; i < MAX_ATTEMPTS; i++) await h.runRetries();
      assert.equal(h.http.to(SLACK_A).length, MAX_ATTEMPTS);
      assert.equal(h.retry.sent.length, 0);
      assert.equal(h.deadLetters.letters.length, 1);
      const letter = h.deadLetters.letters[0];
      assert.equal(letter.reason, "exhausted");
      assert.equal(letter.job.attempt, MAX_ATTEMPTS);
      assert.equal(letter.letter_id, `${letter.job.alert_id}:eng`);
      assert.equal(letter.job.last_error, "slack 503");
      assert.deepEqual(h.opsAlarm.raised, [], "systemic paging comes from aggregate metrics");
      assert.equal((await h.state.getDelivery(letter.job.alert_id, "eng")).status, "dead");
    });

    it("dead-letters a permanent refusal at once", async () => {
      const h = await harness({ teams: acme });
      h.http
        .discordOk(DISCORD_A)
        .route(HOOK_A, ok)
        .route(SLACK_A, () => new Response("invalid_token", { status: 403 }));
      await h.router(sqsEvent(alert()));
      assert.equal(h.retry.sent.length, 0);
      assert.equal(h.deadLetters.letters[0].reason, "rejected");
      assert.equal(h.deadLetters.letters[0].job.last_error, "slack 403 invalid_token");
      assert.deepEqual(h.opsAlarm.raised, []);
      const health = await h.state.getHealth("acme", "eng");
      assert.equal(health?.status, "unhealthy");
      assert.equal(health?.reason, "slack 403 invalid_token");
    });

    it("a later successful delivery clears the channel's unhealthy mark", async () => {
      const h = await harness({ teams: acme });
      let refuse = true;
      h.http
        .discordOk(DISCORD_A)
        .route(HOOK_A, ok)
        .route(SLACK_A, () => (refuse ? new Response("channel_is_archived", { status: 410 }) : ok()));
      await h.router(sqsEvent(alert()));
      assert.equal((await h.state.getHealth("acme", "eng"))?.reason, "slack 410 channel_is_archived");
      refuse = false;
      await h.router(sqsEvent(alert({ tx_hash: TX(2) })));
      assert.equal(await h.state.getHealth("acme", "eng"), undefined);
    });

    it("drops a retry whose channel was deleted meanwhile", async () => {
      const h = await harness({ teams: acme });
      h.http
        .discordOk(DISCORD_A)
        .route(HOOK_A, ok)
        .route(SLACK_A, () => json(500, {}));
      await h.router(sqsEvent(alert()));
      h.teams.acme.monitors["big-transfer"] = ["ops", "siem"];
      const res = await h.runRetries();
      assert.deepEqual(res.batchItemFailures, []);
      assert.equal(h.http.to(SLACK_A).length, 1);
      assert.equal(h.deadLetters.letters.length, 0);
    });

    it("drops and alarms on a malformed retry job", async () => {
      const h = await harness({ teams: acme });
      const res = await h.retryHandler({
        Records: [
          { messageId: "x", body: JSON.stringify({ schema: "lookout.delivery.v1", channel: "eng", attempt: 1 }) },
        ] as never,
      });
      assert.deepEqual(res.batchItemFailures, []);
      assert.equal(h.opsAlarm.raised[0].id, "malformed-delivery-job");
    });
  });

  it("records an engine heartbeat for its dead-man entry and delivers nothing", async () => {
    const h = await harness({
      teams: acme,
      deadman: [
        {
          id: "engine-eth",
          match: { source: "engine.ethereum-mainnet", network: "ethereum_mainnet" },
          everyMs: 300000,
        },
      ],
    });
    const hb = {
      schema: "lookout.alert.v1",
      kind: "heartbeat",
      source: "engine.ethereum-mainnet",
      network: "ethereum_mainnet",
      occurred_at: "2026-12-01T12:00:00Z",
    };
    await h.router(sqsEvent(hb, { ...hb, network: "base_mainnet" }));
    assert.equal((await h.deadmanStore.get("engine-eth")).lastSeen, "2026-12-01T12:00:00.000Z");
    assert.equal(h.http.calls.length, 0);
    assert.equal(h.history.alerts.size, 0);
  });
});
