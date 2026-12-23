// Dalmatian's own telemetry: the EMF helper, the status relay's freshness gauges, the compiler's
// usage gauges, the logger's component field, and the ops notifier that posts alarms to Discord.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { SNSEvent } from "aws-lambda";
import { recordUsage } from "../../src/compiler/lambda.js";
import type { TeamRules } from "../../src/compiler/types.js";
import { createRelayHandler, recordGauges } from "../../src/engine/relay.js";
import { parseEngineStatus } from "../../src/engine/status-file.js";
import { componentOf, silentLogger, warn, type Logger } from "../../src/log.js";
import { emfGauge, gaugeFromEnv, noGauge, type Gauge } from "../../src/metrics.js";
import {
  createNotifyHandler,
  notifyHandler,
  parseAlarm,
  renderAlarm,
  webhookReader,
  type AlarmNotification,
} from "../../src/ops/notify.js";
import { MemoryEngineStatusStore } from "../../src/store/memory.js";

const FIXTURE = readFileSync("test/fixtures/engine-status.json", "utf8");
const NET = "ethereum_mainnet";

type Point = { name: string; dims: Record<string, string>; value: number; unit?: string };
const recorder = () => {
  const points: Point[] = [];
  const gauge: Gauge = (name, dims, value, unit) => points.push({ name, dims, value, unit });
  return { points, gauge, get: (n: string) => points.find((p) => p.name === n) };
};

describe("telemetry: EMF gauge", () => {
  it("writes one EMF line in the namespace with the value under the metric's name", () => {
    const lines: string[] = [];
    emfGauge("Lookout/lookout-staging", (l) => lines.push(l))("Teams", {}, 7, "Count");
    const line = JSON.parse(lines[0]);
    assert.equal(line.Teams, 7);
    assert.deepEqual(line._aws.CloudWatchMetrics[0], {
      Namespace: "Lookout/lookout-staging",
      Dimensions: [[]],
      Metrics: [{ Name: "Teams", Unit: "Count" }],
    });
  });

  it("is a no-op without a configured namespace", () => {
    assert.equal(gaugeFromEnv({}), noGauge);
  });
});

describe("telemetry: status relay gauges", () => {
  const status = (patch: (f: any) => void = () => {}) => {
    const f = JSON.parse(FIXTURE);
    patch(f);
    return parseEngineStatus(JSON.stringify(f));
  };

  it("records block age, status age and watching for the relayed network", () => {
    const r = recorder();
    const s = status((f) => {
      f.written_at = "2026-12-09T00:00:30Z";
      f.networks[NET] = { state: "watching", last_block: 1, last_block_at: "2026-12-09T00:00:00Z" };
    });
    recordGauges(r.gauge, NET, s, Date.parse("2026-12-09T00:01:00Z"));
    assert.deepEqual(r.get("EngineLastBlockAgeSeconds"), {
      name: "EngineLastBlockAgeSeconds",
      dims: { Network: NET },
      value: 60,
      unit: "Seconds",
    });
    assert.equal(r.get("EngineStatusAgeSeconds")?.value, 30);
    assert.equal(r.get("EngineNetworkWatching")?.value, 1);
  });

  it("records not-watching, and no block age when the engine has seen no block", () => {
    const r = recorder();
    const s = status((f) => {
      f.networks[NET] = { state: "not_running", reason: "x", last_block: null, last_block_at: null };
    });
    recordGauges(r.gauge, NET, s, Date.now());
    assert.equal(r.get("EngineNetworkWatching")?.value, 0);
    assert.equal(r.get("EngineLastBlockAgeSeconds"), undefined);
  });

  it("records nothing when there is no file, so the stalled alarm sees missing data", async () => {
    const r = recorder();
    const run = createRelayHandler({
      file: "x",
      network: NET,
      store: new MemoryEngineStatusStore(),
      logger: silentLogger,
      read: async () => null,
      gauge: r.gauge,
    });
    await run();
    assert.equal(r.points.length, 0);
  });

  it("records the gauges on a relayed file", async () => {
    const r = recorder();
    const run = createRelayHandler({
      file: "x",
      network: NET,
      store: new MemoryEngineStatusStore(),
      logger: silentLogger,
      read: async () => Buffer.from(FIXTURE),
      gauge: r.gauge,
    });
    await run();
    assert.ok(r.get("EngineStatusAgeSeconds"));
    assert.ok(r.get("EngineNetworkWatching"));
  });
});

describe("telemetry: compiler usage gauges", () => {
  it("counts teams, teams with monitors, and compiled and excluded monitors, with no team dimension", () => {
    const r = recorder();
    const teams = [
      { slug: "a", id: "a", monitors: [{}, {}] },
      { slug: "b", id: "b", monitors: [] },
      { slug: "c", id: "c", monitors: null },
    ] as unknown as TeamRules[];
    recordUsage(r.gauge, NET, teams, 2, [
      { team: "a", monitor: "m", index: 0, code: "invalid_event", reason: "r" },
      { team: "c", monitor: null, index: null, code: "invalid_team", reason: "r" },
      { team: "a", monitor: "n", index: 1, code: "engine_rejected", reason: "r" },
    ]);
    assert.deepEqual(
      r.points.map((p) => [p.name, p.value, Object.keys(p.dims)]),
      [
        ["Teams", 3, []],
        ["TeamsWithMonitors", 1, []],
        ["MonitorsEnabled", 2, ["Network"]],
        ["MonitorsExcluded", 2, ["Network"]],
        ["MonitorsEngineRejected", 1, ["Network"]],
      ],
    );
  });
});

describe("telemetry: logger", () => {
  it("names the component after the Lambda", () => {
    assert.equal(componentOf("lookout-staging-status-relay"), "status-relay");
    assert.equal(componentOf("lookout-staging-api"), "api");
    assert.equal(componentOf(undefined), undefined);
  });

  it("falls back to info with severity warn for a logger without warn", () => {
    const lines: unknown[] = [];
    const logger: Logger = { info: (msg, f) => lines.push([msg, f]), error: () => {} };
    warn(logger, "odd", { a: 1 });
    assert.deepEqual(lines, [["odd", { a: 1, severity: "warn" }]]);
  });
});

describe("telemetry: ops notifier", () => {
  const ALARM: AlarmNotification = {
    AlarmName: "lookout-staging-engine-stalled",
    AlarmDescription: "The engine has processed no block for 5 minutes.",
    NewStateValue: "ALARM",
    NewStateReason: "Threshold Crossed: 3 datapoints were greater than the threshold (300.0).",
    StateChangeTime: "2026-12-09T00:00:00.000+0000",
    AlarmArn: "arn:aws:cloudwatch:us-east-2:111111111111:alarm:lookout-staging-engine-stalled",
  };
  const event = (...messages: string[]): SNSEvent =>
    ({ Records: messages.map((Message) => ({ Sns: { Message } })) }) as unknown as SNSEvent;

  it("renders the alarm with its state, description, reason and links, mentioning nobody", () => {
    const m = renderAlarm(ALARM, "https://example.test/dash");
    const e = m.embeds[0];
    assert.match(e.title, /ALARM: lookout-staging-engine-stalled/);
    assert.equal(e.description, ALARM.AlarmDescription);
    assert.match(e.fields!.find((f) => f.name === "Reason")!.value, /Threshold Crossed/);
    const links = e.fields!.find((f) => f.name === "Links")!.value;
    assert.match(links, /us-east-2\.console\.aws\.amazon\.com.*alarm\/lookout-staging-engine-stalled/);
    assert.match(links, /example\.test\/dash/);
    assert.deepEqual(m.allowed_mentions, { parse: [] });
    assert.match(renderAlarm({ ...ALARM, NewStateValue: "OK" }).embeds[0].title, /OK:/);
  });

  it("posts each alarm to the webhook it reads, and skips messages that are not alarms", async () => {
    const posts: [string, unknown][] = [];
    let reads = 0;
    const notify = createNotifyHandler({
      webhook: async () => {
        reads++;
        return "https://discord.com/api/webhooks/1/token";
      },
      discord: { post: async (url, msg) => (posts.push([url, msg]), {}) },
      logger: silentLogger,
    });
    await notify(event(JSON.stringify(ALARM), "not json", JSON.stringify({ hello: 1 })));
    assert.equal(posts.length, 1);
    assert.equal(posts[0][0], "https://discord.com/api/webhooks/1/token");
    assert.equal(reads, 1);
  });

  it("throws when the post fails, so the bounded retry runs and the error alarm counts it", async () => {
    const notify = createNotifyHandler({
      webhook: async () => "https://discord.com/api/webhooks/1/token",
      discord: {
        post: async () => {
          throw new Error("discord 500");
        },
      },
      logger: silentLogger,
    });
    await assert.rejects(notify(event(JSON.stringify(ALARM))), /discord 500/);
  });

  it("never logs the webhook URL", async () => {
    const lines: string[] = [];
    const logger: Logger = {
      info: (m, f) => lines.push(JSON.stringify([m, f])),
      error: (m, f) => lines.push(JSON.stringify([m, f])),
    };
    const notify = createNotifyHandler({
      webhook: async () => "https://discord.com/api/webhooks/1/SECRET-TOKEN",
      discord: { post: async () => ({}) },
      logger,
    });
    await notify(event(JSON.stringify(ALARM), "x"));
    assert.ok(lines.length > 0);
    assert.ok(lines.every((l) => !l.includes("SECRET-TOKEN")));
  });

  it("does not keep the placeholder: it fails without quoting it and reads the parameter again", async () => {
    const values = ["unset", "https://evil.example/api/webhooks/1/x", "https://discord.com/api/webhooks/1/token"];
    const names: string[] = [];
    const webhook = webhookReader(
      async (name) => (names.push(name), values.shift()!),
      "/lookout-staging/ops/discord-webhook",
    );
    await assert.rejects(webhook(), (e: Error) => /not configured/.test(e.message) && !e.message.includes("unset"));
    await assert.rejects(webhook(), (e: Error) => !e.message.includes("evil.example"));
    assert.equal(await webhook(), "https://discord.com/api/webhooks/1/token");
    // A valid URL is kept: no further reads.
    assert.equal(await webhook(), "https://discord.com/api/webhooks/1/token");
    assert.equal(names.length, 3);
    assert.ok(names.every((n) => n === "/lookout-staging/ops/discord-webhook"));
  });

  it("runs as Lambda invokes it, with the context as the second argument", async () => {
    // Regression: the entry point once took the parameter reader as its second parameter, so the deployed
    // function called the Lambda context as a function ("read is not a function") on its first alarm.
    const saved = process.env.LOOKOUT_OPS_WEBHOOK_PARAMETER;
    process.env.LOOKOUT_OPS_WEBHOOK_PARAMETER = "/lookout-staging/ops/discord-webhook";
    try {
      const names: string[] = [];
      const posts: string[] = [];
      const lambdaHandler: (event: SNSEvent, context: unknown) => Promise<void> = notifyHandler(
        async (name) => (names.push(name), "https://discord.com/api/webhooks/1/token"),
        { post: async (url) => (posts.push(url), {}) },
        silentLogger,
      );
      const context = {
        functionName: "lookout-staging-ops-notify",
        awsRequestId: "r-1",
        getRemainingTimeInMillis: () => 1000,
      };
      await lambdaHandler(event(JSON.stringify(ALARM)), context);
      assert.deepEqual(names, ["/lookout-staging/ops/discord-webhook"]);
      assert.deepEqual(posts, ["https://discord.com/api/webhooks/1/token"]);
    } finally {
      if (saved === undefined) {
        delete process.env.LOOKOUT_OPS_WEBHOOK_PARAMETER;
      } else {
        process.env.LOOKOUT_OPS_WEBHOOK_PARAMETER = saved;
      }
    }
  });

  it("parses only CloudWatch alarm notifications", () => {
    assert.equal(parseAlarm("{}"), null);
    assert.equal(parseAlarm("nope"), null);
    assert.equal(parseAlarm(JSON.stringify(ALARM))?.AlarmName, ALARM.AlarmName);
  });
});
