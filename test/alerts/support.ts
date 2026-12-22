// Test harness for the alert path: real router, clients and cipher; fake HTTP,
// in-memory stores and queues.
import { randomBytes } from "node:crypto";
import type { SQSEvent } from "aws-lambda";
import { MemoryChannelSource, type MemoryTeam } from "../../src/alerts/channels.js";
import { MemoryDeadmanStore, type DeadmanEntry } from "../../src/alerts/deadman.js";
import type { AlertEnvelope } from "../../src/alerts/envelope.js";
import { DestinationLanes, type LaneLimits } from "../../src/alerts/lanes.js";
import { noMetric } from "../../src/alerts/metrics.js";
import { MemoryDeadLetterQueue, MemoryRetryQueue, RecordingOpsAlarm } from "../../src/alerts/retry.js";
import { createRetryHandler } from "../../src/alerts/retry-handler.js";
import { createRouter } from "../../src/alerts/router.js";
import { DiscordClient } from "../../src/alerts/sinks/discord.js";
import { SlackClient } from "../../src/alerts/sinks/slack.js";
import { WebhookClient } from "../../src/alerts/sinks/webhook.js";
import { MemoryRouterState } from "../../src/alerts/state.js";
import type { ChannelType } from "../../src/alerts/types.js";
import { silentLogger, type Logger } from "../../src/log.js";
import { MemoryAlertStore } from "../../src/store/memory.js";
import { LocalKeyCipher, type SecretContext } from "../../src/secrets/cipher.js";

/** Resolves every test host to a public documentation-free address. */
export const publicResolver = async () => ["93.184.216.34"];

export const TX = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

export function alert(extra: Partial<AlertEnvelope> = {}): AlertEnvelope {
  return {
    schema: "lookout.alert.v1",
    kind: "alert",
    source: "engine.ethereum-mainnet",
    network: "ethereum_mainnet",
    occurred_at: "2026-12-01T12:00:00.000Z",
    team_id: "acme",
    monitor: "big-transfer",
    tx_hash: TX(1),
    log_index: 0,
    severity: "HIGH",
    summary: "Transfer of 2,500,000 USDC",
    ...extra,
  };
}

let seq = 0;
/** An SQS event whose records are EventBridge events carrying `details`. */
export function sqsEvent(...details: unknown[]): SQSEvent {
  return {
    Records: details.map((detail) => {
      seq += 1;
      return {
        messageId: `m${seq}`,
        body: JSON.stringify({ id: `evt-${seq}`, "detail-type": "lookout.alert", source: "lookout.engine", detail }),
      } as SQSEvent["Records"][0];
    }),
  };
}

/** The same SQS record delivered again (an SQS retry): same messageId and event id. */
export const redeliver = (e: SQSEvent): SQSEvent => structuredClone(e);

export interface Call {
  url: string;
  method: string;
  body: any;
  headers: Record<string, string>;
}
type Responder = (call: Call, n: number) => Response | Promise<Response>;

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
export const ok = () => new Response("ok", { status: 200 });

/** Routes requests by URL prefix; records every call. Unrouted URLs throw like a DNS failure would. */
export class FakeHttp {
  readonly calls: Call[] = [];
  private readonly routes: { prefix: string; respond: Responder; n: number }[] = [];
  private discordIds = 0;

  route(prefix: string, respond: Responder): this {
    this.routes.unshift({ prefix, respond, n: 0 });
    return this;
  }

  /** Default Discord behaviour: posts return a new message id, edits succeed. */
  discordOk(prefix: string): this {
    return this.route(prefix, (c) =>
      c.method === "POST" ? json(200, { id: `msg${++this.discordIds}` }) : json(200, {}),
    );
  }

  to(prefix: string): Call[] {
    return this.calls.filter((c) => c.url.startsWith(prefix));
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers,
    };
    this.calls.push(call);
    const r = this.routes.find((x) => url.startsWith(x.prefix));
    if (!r) throw new TypeError(`fetch failed for ${url}`);
    r.n += 1;
    return r.respond(call, r.n);
  };
}

export interface ChannelSpec {
  type: ChannelType;
  url: string;
}

export interface HarnessOptions {
  teams?: Record<string, { channels: Record<string, ChannelSpec>; monitors: Record<string, string[]> }>;
  lanes?: LaneLimits;
  deadman?: DeadmanEntry[];
  logger?: Logger;
  now?: () => number;
}

export async function harness(opts: HarnessOptions = {}) {
  const cipher = new LocalKeyCipher(randomBytes(32));
  const decrypts: SecretContext[] = [];
  const spyCipher = {
    encrypt: cipher.encrypt.bind(cipher),
    decrypt: async (ct: string, ctx: SecretContext) => {
      decrypts.push(ctx);
      return cipher.decrypt(ct, ctx);
    },
  };
  const teams: Record<string, MemoryTeam> = {};
  for (const [team, t] of Object.entries(opts.teams ?? {})) {
    teams[team] = { channels: {}, monitors: { ...t.monitors } };
    for (const [name, c] of Object.entries(t.channels)) {
      teams[team].channels[name] = { type: c.type, secret: await cipher.encrypt(c.url, { team, channel: name }) };
    }
  }
  const channels = new MemoryChannelSource(teams);
  const http = new FakeHttp();
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };
  const now = opts.now ?? Date.now;
  const state = new MemoryRouterState(now);
  const history = new MemoryAlertStore();
  /** The team's recorded alerts, synchronously, in write order. */
  const historyOf = (team: string) => history.alerts.get(team) ?? [];
  const retry = new MemoryRetryQueue();
  const deadLetters = new MemoryDeadLetterQueue();
  const opsAlarm = new RecordingOpsAlarm();
  const deadmanStore = new MemoryDeadmanStore(now);
  const lanes = () => new DestinationLanes(opts.lanes, now);
  const base = {
    state,
    cipher: spyCipher,
    sinks: {
      discord: new DiscordClient(http.fetch, sleep),
      slack: new SlackClient(http.fetch, sleep),
      webhook: new WebhookClient(http.fetch, sleep, publicResolver),
    },
    retry,
    deadLetters,
    opsAlarm,
    logger: opts.logger ?? silentLogger,
    metric: noMetric,
    now,
  };
  // A fresh set of lanes per invocation, as a fresh Lambda container would have.
  const router = (e: SQSEvent, context?: { getRemainingTimeInMillis(): number }) =>
    createRouter({
      ...base,
      lanes: lanes(),
      history,
      channels,
      deadman: { entries: opts.deadman ?? [], store: deadmanStore },
    })(e, context);
  const retryHandler = (e: SQSEvent) => createRetryHandler({ ...base, lanes: lanes(), channels })(e);
  /** Feed every queued job (or the given ones) to the retry handler, clearing the queue first. */
  const runRetries = async () => {
    const jobs = retry.sent.splice(0);
    return retryHandler({
      Records: jobs.map((j, i) => ({ messageId: `r${i}`, body: JSON.stringify(j.job) }) as SQSEvent["Records"][0]),
    });
  };
  return {
    router,
    retryHandler,
    runRetries,
    history,
    historyOf,
    state,
    channels,
    teams,
    http,
    retry,
    deadLetters,
    opsAlarm,
    deadmanStore,
    decrypts,
    sleeps,
    cipher,
  };
}

export const DISCORD_A = "https://discord.com/api/webhooks/111/acme-token";
export const SLACK_A = "https://hooks.slack.com/services/T0/B0/acme-token";
export const HOOK_A = "https://hooks.acme.example/lookout";
export const DISCORD_G = "https://discord.com/api/webhooks/222/globex-token";
export const SLACK_G = "https://hooks.slack.com/services/T1/B1/globex-token";
export const HOOK_G = "https://hooks.globex.example/lookout";
