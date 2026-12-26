// Test server: the production app (src/app.ts) on node:http over an in-memory
// store, seeded like the mock (teams acme and globex, two bearer tokens). Test
// seams replace the mock's /__mock/* endpoints: tests arrange state through
// `stores` and `backtest` directly, and `seedRoutes` adds an HTTP /__mock/seed
// for the lookout-skills scenarios. None of this exists in the production
// handler; it is wired here, at test server construction, only.
import { randomBytes } from "node:crypto";
import type { Sinks } from "../../src/alerts/deliver.js";
import { DiscordClient } from "../../src/alerts/sinks/discord.js";
import { SlackClient } from "../../src/alerts/sinks/slack.js";
import { WebhookClient } from "../../src/alerts/sinks/webhook.js";
import { MemoryApplyQueue, type ApplyQueue } from "../../src/apply-queue.js";
import { createApp, type ApiRequest, type ApiResponse, type AppDeps, type OAuthMetadata } from "../../src/app.js";
import { StaticTokenVerifier } from "../../src/auth/static.js";
import { TeamTokenVerifier } from "../../src/auth/team-token.js";
import type { IdentityDirectory } from "../../src/auth/workos-users.js";
import { ChainVerifier, userPrincipal, type TokenVerifier } from "../../src/auth/verifier.js";
import type { Backtester, BacktestResult } from "../../src/backtest.js";
import type { StripeClient } from "../../src/billing/stripe.js";
import type { StripeWebhook } from "../../src/billing/webhook.js";
import { normalise } from "../../src/domain/monitors.js";
import { DEFAULT_NETWORKS } from "../../src/domain/schema.js";
import type { Alert, Monitor, Team } from "../../src/domain/types.js";
import { MemoryFeedbackNotifier, type FeedbackNotifier } from "../../src/feedback/notify.js";
import { createHttpServer, listen, type Handler } from "../../src/http.js";
import { silentLogger } from "../../src/log.js";
import { LocalKeyCipher } from "../../src/secrets/cipher.js";
import { MemoryStores, type MemoryTeam } from "../../src/store/memory.js";

export const USERS = {
  dev: { id: "user_1", email: "dev@example.com", token: "test-token" },
  ops: { id: "user_2", email: "ops@example.com", token: "other-token" },
  // In no team: each has only a personal team.
  solo: { id: "user_3", email: "solo@example.com", token: "solo-token" },
  solo2: { id: "user_4", email: "solo2@example.com", token: "solo2-token" },
};

/** Backtest fixtures by team and monitor name, as the mock's team.backtest was. */
export class FixtureBacktester implements Backtester {
  readonly fixtures = new Map<string, Record<string, { matches: number; samples: string[] }>>();
  set(team: string, monitor: string, result: { matches: number; samples: string[] }) {
    this.fixtures.set(team, { ...this.fixtures.get(team), [monitor]: result });
  }
  async run(team: Team, monitors: Monitor[]): Promise<BacktestResult[]> {
    const mine = this.fixtures.get(team.slug) ?? {};
    return monitors.map((m) => {
      if (m.check) return { name: m.name, supported: false, matches: null, samples: [] };
      const b = Object.hasOwn(mine, m.name) ? mine[m.name] : { matches: 0, samples: [] };
      return { name: m.name, supported: true, matches: b.matches, samples: b.samples };
    });
  }
}

export interface TestServer {
  url: string;
  stores: MemoryStores;
  backtest: FixtureBacktester;
  cipher: LocalKeyCipher;
  /** The compile triggers apply sent (the default queue), or the queue given in the options. */
  applyQueue: MemoryApplyQueue | ApplyQueue | null;
  oauth: OAuthMetadata;
  /** "METHOD template status" for every response, as the mock's `seen`. */
  seen: Set<string>;
  /** What POST /feedback sent (the default notifier), or null when the options gave another one. */
  feedback: MemoryFeedbackNotifier | null;
  /** The fields of every per-request log line. */
  requests: Record<string, unknown>[];
  /** The app's handler, for a test that needs a source IP the listener never has (it is always 127.0.0.1). */
  app: Handler;
  /** Every line the app logged at error level. */
  errors: { msg: string; fields?: Record<string, unknown> }[];
  /** Every line the app logged at info level, other than the per-request line. */
  infos: { msg: string; fields?: Record<string, unknown> }[];
  team(slug: string): MemoryTeam;
  /** Replaces a team's monitors without plan or validation, and bumps the revision (mock /__mock/seed). */
  seedMonitors(slug: string, monitors: unknown[]): void;
  /** Records alerts for a team, as the alert path will (mock /__mock/seed). */
  seedAlerts(slug: string, alerts: Alert[]): Promise<void>;
  close(): Promise<void>;
}

export interface TestServerOptions {
  /** Adds POST /__mock/seed, for driving the lookout-skills scenarios over HTTP. */
  seedRoutes?: boolean;
  verifier?: TokenVerifier;
  planTtlMs?: number;
  /** Default: a MemoryApplyQueue. Null runs the app as a deployment with no queue configured. */
  applyQueue?: ApplyQueue | null;
  now?: () => number;
  /** The app's elapsed-time clock (AppDeps.elapsed); defaults to `now`, so a test's one clock drives both. */
  elapsed?: () => number;
  port?: number;
  /** AppDeps.maxUnclaimedTeams; default 100, so sign-up is on. */
  maxUnclaimedTeams?: number;
  /** AppDeps.signupsPerAddress and signupWindowMs; default the app's own (3 per UTC day). */
  signupsPerAddress?: number;
  signupWindowMs?: number;
  /** Stripe for the upgrade routes (test/support/fake-stripe.ts). Default: none, so they answer 503. */
  billing?: { stripe: StripeClient; returnUrl: string; checkoutPaused?: boolean } | null;
  /** POST /webhooks/stripe; default none, which the route answers with 500. */
  stripeWebhook?: StripeWebhook | null;
  /** Default: a MemoryFeedbackNotifier. Null runs the app as a deployment with no feedback topic. */
  feedbackNotifier?: FeedbackNotifier | null;
  /** AppDeps.directory, for DELETE /v1/me. Default: none, so it answers 503. */
  directory?: IdentityDirectory | null;
  /** Serves this handler in place of the app, built from the app's own dependencies (test/support/mcp.ts). */
  wrap?: (deps: AppDeps) => Handler;
  /** The channel clients test alerts are sent with. Default: the real clients over a fetch that always fails. */
  sinks?: Sinks;
}

/** No test reaches the network: an unrouted request fails as a DNS failure would. */
const noNetwork: typeof fetch = async () => {
  throw new TypeError("fetch failed");
};
const noSleep = async () => {};
const offlineSinks = (): Sinks => ({
  discord: new DiscordClient(noNetwork, noSleep),
  slack: new SlackClient(noNetwork, noSleep),
  webhook: new WebhookClient(noNetwork, noSleep, async () => ["93.184.216.34"]),
});

export async function startTestServer(opts: TestServerOptions = {}): Promise<TestServer> {
  const stores = new MemoryStores();
  const backtest = new FixtureBacktester();
  const cipher = new LocalKeyCipher(randomBytes(32));
  const seen = new Set<string>();
  const applyQueue = opts.applyQueue === undefined ? new MemoryApplyQueue() : opts.applyQueue;
  const feedback = opts.feedbackNotifier === undefined ? new MemoryFeedbackNotifier() : null;
  const errors: TestServer["errors"] = [];
  const requests: TestServer["requests"] = [];
  const infos: TestServer["infos"] = [];

  await stores.teams.putTeam({ slug: "acme", name: "Acme Corp", plan: "starter", limit: 10 });
  await stores.teams.addMember("acme", userPrincipal(USERS.dev.id));
  await stores.teams.addMember("acme", userPrincipal(USERS.ops.id));
  await stores.teams.addChannel(
    "acme",
    { name: "security", type: "discord" },
    await cipher.encrypt("https://hooks.example/security", { team: "acme", channel: "security" }),
  );
  await stores.teams.putTeam({ slug: "globex", name: "Globex", plan: "enterprise", limit: null });

  const team = (slug: string) => {
    const t = stores.teams.teams.get(slug);
    if (!t) throw new Error(`unknown team ${slug}`);
    return t;
  };
  const seedMonitors = (slug: string, monitors: unknown[]) => {
    const t = team(slug);
    const before = t.monitors;
    t.monitors = monitors.map(normalise);
    stores.teams.reindexTeam(slug, before, t.monitors);
    t.revision += 1;
  };
  const seedAlerts = async (slug: string, alerts: Alert[]) => {
    for (const a of alerts) await stores.alerts.record(slug, a);
  };

  let url = "";
  const oauth = {
    issuer: "https://auth.lookout.test",
    device_authorization_endpoint: "https://auth.lookout.test/oauth/device",
    token_endpoint: "https://auth.lookout.test/oauth/token",
    // The id the lookout-skills mock serves and accepts.
    client_id: "dalmatian-cli",
  };
  const deps: AppDeps = {
    stores,
    verifier:
      opts.verifier ??
      new ChainVerifier([
        new TeamTokenVerifier(stores.tokens, opts.now),
        new StaticTokenVerifier(
          Object.values(USERS).map((u) => ({ token: u.token, user: { id: u.id, email: u.email } })),
        ),
      ]),
    cipher,
    backtester: backtest,
    oauth,
    networks: DEFAULT_NETWORKS,
    planTtlMs: opts.planTtlMs ?? 3600_000,
    applyQueue,
    billing: opts.billing ?? null,
    stripeWebhook: opts.stripeWebhook ?? null,
    feedbackNotifier: opts.feedbackNotifier === undefined ? feedback : opts.feedbackNotifier,
    sinks: opts.sinks ?? offlineSinks(),
    directory: opts.directory ?? null,
    // Coverage comes from the production "request" log line, so the app needs no test hook.
    logger: {
      ...silentLogger,
      error: (msg, fields) => errors.push({ msg, fields }),
      info: (msg, f) => {
        if (msg === "request") {
          seen.add(`${f?.method} ${f?.route} ${f?.status}`);
          requests.push({ ...f });
        } else {
          infos.push({ msg, fields: f });
        }
      },
    },
    now: opts.now,
    elapsed: opts.elapsed ?? opts.now,
    maxUnclaimedTeams: opts.maxUnclaimedTeams ?? 100,
    ...(opts.signupsPerAddress !== undefined ? { signupsPerAddress: opts.signupsPerAddress } : {}),
    ...(opts.signupWindowMs !== undefined ? { signupWindowMs: opts.signupWindowMs } : {}),
  };
  const app = opts.wrap ? opts.wrap(deps) : createApp(deps);

  const handler = opts.seedRoutes ? withSeedRoutes(app, { team, seedMonitors, seedAlerts }) : app;
  const listening = await listen(createHttpServer(handler), opts.port ?? 0);
  url = listening.url;

  return {
    url,
    stores,
    backtest,
    cipher,
    applyQueue,
    oauth,
    seen,
    feedback,
    errors,
    infos,
    requests,
    app,
    team,
    seedMonitors,
    seedAlerts,
    close: listening.close,
  };
}

type Seams = Pick<TestServer, "team" | "seedMonitors" | "seedAlerts">;

/** The mock's /__mock/seed, outside the contract and the bearer check. */
function withSeedRoutes(app: (r: ApiRequest) => Promise<ApiResponse>, seams: Seams) {
  const reply = (status: number, body: unknown): ApiResponse => ({
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return async (req: ApiRequest): Promise<ApiResponse> => {
    if (!req.path.startsWith("/__mock/")) return app(req);
    if (req.method !== "POST" || req.path !== "/__mock/seed") return reply(404, { error: "not_found" });
    const b = req.body ? JSON.parse(req.body) : {};
    let t: MemoryTeam;
    try {
      t = seams.team(typeof b.team === "string" ? b.team : "");
    } catch {
      return reply(404, { error: "unknown team" });
    }
    if (b.monitors) seams.seedMonitors(t.slug, b.monitors);
    if (b.alerts) await seams.seedAlerts(t.slug, b.alerts);
    return reply(200, { ok: true, revision: t.revision });
  };
}
