// The control plane, independent of transport: a function from a request to a
// response. src/http.ts serves it over node:http and src/lambda.ts behind API
// Gateway. The routes and their checks follow the mock (lookout-skills
// mock/server.ts) in the same order, so the mock's contract tests apply.
import { createHash, randomBytes } from "node:crypto";
import type { Sinks } from "./alerts/deliver.js";
import { DiscordClient } from "./alerts/sinks/discord.js";
import { SlackClient } from "./alerts/sinks/slack.js";
import { WebhookClient } from "./alerts/sinks/webhook.js";
import { sendTestAlert } from "./alerts/test-alert.js";
import { applyMessages, type ApplyQueue } from "./apply-queue.js";
import { userPrincipal, type Identity, type TokenVerifier } from "./auth/verifier.js";
import type { Backtester } from "./backtest.js";
import { Catalogue, plansCacheControl } from "./billing/catalogue.js";
import { endTeamSubscriptions, readTeamSubscriptions, type TeamSubscriptions } from "./billing/close.js";
import type { StripeClient } from "./billing/stripe.js";
import { REQUEST_BUDGET_MS, subscriptionView, upgradeView, Upgrades } from "./billing/upgrade.js";
import { WORKOS_USER_ID, type IdentityDirectory } from "./auth/workos-users.js";
import { createBillingSync, type StripeWebhook } from "./billing/webhook.js";
import { compile, COMPILED_CHECKS, errorsForTeam, type CompileErrorCode } from "./compiler/index.js";
import { assertMatchesContract } from "./contract/openapi.js";
import { newSigningKey, packWebhookSecret } from "./secrets/webhook-secret.js";
import { channelExists, CHANNELS_FULL, MAX_MONITOR_SET_BYTES, monitorSetBytes } from "./domain/limits.js";
import {
  MAX_FEEDBACK_PER_DAY,
  MAX_GAP_EMAILS_PER_DAY,
  newFeedbackId,
  parseFeedbackBody,
  type FeedbackRecord,
} from "./domain/feedback.js";
import { diff, listKey, normalise, UnplannableList, validate, type FieldError } from "./domain/monitors.js";
import { personalSlug, personalTeam } from "./domain/personal.js";
import {
  parseAccountDeleteBody,
  parseApplyBody,
  parseChannelBody,
  parseInviteAcceptBody,
  parseInviteCreateBody,
  parseMemberUpdateBody,
  parsePlanBody,
  parseTeamCreateBody,
  parseTeamDeleteBody,
  parseTeamUpdateBody,
  parseClaimBody,
  parseChannelTestBody,
  parseTokenBody,
  parseUpgradeBody,
} from "./domain/requests.js";
import { schemaDocument } from "./domain/schema.js";
import {
  callerRole,
  INVITE_DAYS,
  INVITE_ID,
  inviteView,
  MAX_CREATED_TEAMS,
  MAX_OPEN_INVITES,
  memberView,
  newInvite,
  parseInvite,
  PERSONAL_PREFIX,
  slugFromName,
  validSlug,
  type Actor,
  type Role,
} from "./domain/teams.js";
import { hasEnded, isLive, isTerminal, type BillingRecord } from "./domain/billing.js";
import { PERSONAL_PLAN } from "./domain/plans.js";
import {
  isExpired,
  isUnclaimed,
  claimedNext,
  newUnclaimedTeam,
  DEFAULT_SIGNUP_WINDOW_MS,
  DEFAULT_SIGNUPS_PER_ADDRESS,
  signupWindow,
  UNCLAIMED_CHANNEL_TYPES,
  UNCLAIMED_NO_FUNCTIONS,
  UNCLAIMED_SLUG,
} from "./domain/unclaimed.js";
import {
  DEFAULT_TOKEN_DAYS,
  hashSecret,
  isTokenIdentity,
  MAX_LIVE_TOKENS_PER_TEAM,
  newToken,
  parseToken,
  secretMatches,
  TOKEN_ID,
  tokenView,
} from "./domain/tokens.js";
import type { Monitor, Team } from "./domain/types.js";
import { DEFAULT_ENGINE_STALE_SECONDS, engineBehind, engineHealth, engineMonitorProblem } from "./engine/health.js";
import { ApiError, errorBody, STATUS } from "./errors.js";
import {
  indexDocument,
  noRouteHeaders,
  openapiDocument,
  plansDocument,
  PUBLIC_CACHE_CONTROL,
  type PublicInfo,
} from "./public.js";
import { finishDeletion } from "./team-deletion.js";
import { sharedFunctionWrites, unindexed } from "./shared-functions.js";
import { lastGapEmailNote, notifyFailure, type FeedbackNotifier } from "./feedback/notify.js";
import { bestEffort } from "./best-effort.js";
import { warn, type Logger } from "./log.js";
import { noGauge, type Gauge } from "./metrics.js";
import { statusClass, usageLabels, type Principal } from "./usage/labels.js";
import type { SecretCipher } from "./secrets/cipher.js";
import { TEST_SEND_WINDOW_MS, type Stores } from "./store/types.js";

const COMPILE_FIELD: Record<CompileErrorCode, string> = {
  invalid_team: "",
  unclaimed_expired: "",
  invalid_monitor: "",
  unsupported_network: "network",
  engine_rejected: "",
  invalid_name: "name",
  name_collision: "name",
  filename_collision: "name",
  invalid_address: "address",
  invalid_event: "events",
  invalid_function: "functions",
  invalid_expression: "expression",
  unsupported_check: "check",
  invalid_transaction: "transaction",
  unsupported_transaction: "transaction",
};

/**
 * What the rule compiler would leave out of the engine's snapshot, as validation errors. A monitor the
 * compiler cannot translate is refused at plan and apply; stored, it would read as active in `status`
 * while the engine never ran it (which is still the case for a monitor with a `check` the compiler does not compile, COMPILED_CHECKS). The compile is the pure one the compiler Lambda runs, for this team alone.
 * Function declarations shared with other teams are checked separately (sharedFunctionWrites).
 */
function compileErrors(slug: string, monitors: Monitor[], networks: string[]): FieldError[] {
  const seen = new Set<string>();
  const out: FieldError[] = [];
  for (const network of new Set(monitors.map((m) => m.network))) {
    // The scripts' contents do not affect the errors; passing them keeps the file reads out of the API.
    const result = compile([{ slug, id: slug, monitors }], network, {
      configuredChains: networks,
      notifyScript: "",
      eoaApprovalScript: "",
    });
    for (const e of errorsForTeam(result, slug)) {
      // Checks the compiler does not compile yet keep the mock's behaviour: accepted and stored, though the
      // compiler leaves them out, so nothing else it says about such a monitor refuses the plan either.
      const check = e.index !== null ? monitors[e.index].check : undefined;
      if (check !== undefined && !COMPILED_CHECKS.has(check.type)) continue;
      const error = { monitor: e.monitor ?? "", field: COMPILE_FIELD[e.code], message: e.reason };
      const key = JSON.stringify(error);
      if (!seen.has(key)) out.push(error);
      seen.add(key);
    }
  }
  return out;
}

export interface ApiRequest {
  method: string;
  /** The raw (still percent-encoded) path, without the query string. */
  path: string;
  query: URLSearchParams;
  /** Header names in lower case. */
  headers: Record<string, string | undefined>;
  body: string | undefined;
  /**
   * The body's exact bytes, for a route that must see them unchanged (the Stripe webhook verifies its signature over
   * them). The transports set it; when absent, `body` is taken as UTF-8.
   */
  rawBody?: Buffer;
  /** The transport's request id (API Gateway's, which the access log also carries), for the request log line. */
  requestId?: string;
  /** The caller's address as the transport saw it (never a client header). Absent: sign-up refuses. */
  sourceIp?: string;
}

export interface ApiResponse {
  status: number;
  headers: Record<string, string>;
  body?: string;
}

/** The parts of the discovery document that come from configuration. */
export interface OAuthMetadata {
  /** This API's canonical public URL, from configuration; never derived from a request. */
  issuer: string;
  device_authorization_endpoint: string;
  token_endpoint: string;
  /**
   * The OAuth client id a public client sends to the two endpoints above, so the CLI needs no client-id
   * setting of its own. Not a secret. Omitted from the document when unset.
   */
  client_id?: string;
}

/** The only grants the CLI uses; it is a public client with no secret (RFC 8414, section 2). */
export const OAUTH_GRANT_TYPES = ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"];
export const OAUTH_TOKEN_AUTH_METHODS = ["none"];
/** Required by RFC 8414; empty because this metadata names no authorization endpoint. */
export const OAUTH_RESPONSE_TYPES: string[] = [];

export interface AppDeps {
  /** The total cap on unclaimed teams (LOOKOUT_MAX_UNCLAIMED_TEAMS); undefined or 0 turns POST /v1/signup off. */
  maxUnclaimedTeams?: number;
  /** Sign-ups one source address may make per window (LOOKOUT_SIGNUPS_PER_ADDRESS); default DEFAULT_SIGNUPS_PER_ADDRESS. */
  signupsPerAddress?: number;
  /** The fixed per-address window in ms (LOOKOUT_SIGNUP_WINDOW_SECONDS); default DEFAULT_SIGNUP_WINDOW_MS, a UTC day. */
  signupWindowMs?: number;
  stores: Stores;
  verifier: TokenVerifier;
  cipher: SecretCipher;
  backtester: Backtester;
  /**
   * Served at /.well-known/oauth-authorization-server as this API's own metadata:
   * the issuer is this API, and the endpoints are the identity provider's, where
   * the device flow itself runs.
   */
  oauth: OAuthMetadata;
  networks: string[];
  planTtlMs: number;
  /**
   * Where an applied change is sent for compiling (apply-queue.ts). Null when the deployment
   * names no queue: apply then refuses before writing, since a stored change that never
   * compiles would read as live in `status` while the engine never runs it.
   */
  applyQueue: ApplyQueue | null;
  /**
   * How old the engine's relayed status may be before `status` stops trusting it (engine/health.ts). Default
   * DEFAULT_ENGINE_STALE_SECONDS.
   */
  engineStaleSeconds?: number;
  /**
   * Stripe, for the upgrade and billing-portal routes. Absent or null when the deployment has no Stripe
   * key: those routes then answer 503 wherever they would have to reach Stripe. `checkoutPaused` refuses POST /upgrade
   * with that same 503 and leaves the portal and GET /upgrade working (LOOKOUT_CHECKOUT_PAUSED).
   */
  billing?: { stripe: StripeClient; returnUrl: string; checkoutPaused?: boolean } | null;
  /**
   * POST /webhooks/stripe. Null when the deployment has no Stripe configuration: the route then answers
   * 500, so Stripe keeps the event and resends it once the configuration exists.
   */
  stripeWebhook?: StripeWebhook | null;
  /**
   * Where POST /feedback sends each stored submission. Absent or null when the deployment names no feedback
   * topic: submissions are then stored and logged, and reach no one until the topic exists.
   */
  feedbackNotifier?: FeedbackNotifier | null;
  /** The channel clients POST /channels/{name}/test sends with. Default: the router's own, made on first use. */
  sinks?: Sinks;
  /**
   * Where DELETE /v1/me deletes the sign-in identity. Absent or null when the deployment has no WorkOS API
   * key: the route then answers 503 before writing anything.
   */
  directory?: IdentityDirectory | null;
  logger: Logger;
  now?: () => number;
  /**
   * Milliseconds on a clock that only moves forward, for in-process cache ages (the GET /v1/plans price cache), so a
   * wall-clock adjustment cannot stretch them. Default: performance.now().
   */
  elapsed?: () => number;
  /** Usage metrics, ApiRequests and ClientCommands. Default: none. */
  gauge?: Gauge;
  /** Whether the MCP front serves its pages in front of this app; GET / then links them. */
  mcp?: boolean;
  /** True for the app appAs builds for the MCP server, whose calls are attributed to client `mcp`. */
  inProcess?: boolean;
}

/** A team slug as the store spells it; anything else is not logged. */
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** The methods a route can have; any other method is metered as `OTHER`, so a caller cannot mint a metric label. */
const METHODS: ReadonlySet<string> = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

export const MAX_BODY_BYTES = 1024 * 1024;
export const MAX_ALERTS = 1000;
/** Test alerts a team may send per minute (TEST_SEND_WINDOW_MS), over all its channels. */
export const MAX_TEST_SENDS_PER_MINUTE = 5;
/** The longest an apply waits for the last-alert dates of the monitors it deleted or created to go. */
const FORGET_WAIT_MS = 2000;
const DAY = 24 * 3600_000;
/** Attempts at an apply whose shared function entries another apply keeps changing (sharedFunctionWrites). */
const APPLY_CONTENTION_ATTEMPTS = 5;
/** The status reason for a monitor the compiler left out whose detailed error was not kept (store cappedStatus). */
const LEFT_OUT = "the compiler left this monitor out of the engine snapshot; its detailed error was not kept";

interface Ctx {
  params: string[];
  body: unknown;
  identity: Identity | null;
  method: string;
  query: URLSearchParams;
  headers: ApiRequest["headers"];
  /** The unparsed body, for a route registered with `raw`. */
  raw: Buffer | undefined;
  /** Set by teamFor once the caller is shown to belong to the team: the only team the request line records. */
  resolved: { team?: string };
  sourceIp?: string;
}
type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
interface Route {
  method: string;
  template: string;
  re: RegExp;
  auth: boolean;
  /** The handler reads (and bounds) the body itself (c.raw), or ignores it; it is not parsed as JSON. */
  raw: boolean;
  handler: (c: Ctx) => Promise<Reply>;
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

export function createApp(deps: AppDeps): (req: ApiRequest) => Promise<ApiResponse> {
  const { stores, verifier, cipher, backtester, applyQueue, logger } = deps;
  const now = deps.now ?? Date.now;
  const gauge = deps.gauge ?? noGauge;
  const inProcess = deps.inProcess ?? false;
  const engineStaleSeconds = deps.engineStaleSeconds ?? DEFAULT_ENGINE_STALE_SECONDS;
  let sinks = deps.sinks;
  const channelSinks = (): Sinks =>
    (sinks ??= { discord: new DiscordClient(), slack: new SlackClient(), webhook: new WebhookClient() });
  const schema = schemaDocument(deps.networks);
  const billingSync = createBillingSync({ store: stores.billing, logger, now });
  const upgrades = new Upgrades({
    store: stores.billing,
    stripe: deps.billing?.stripe ?? null,
    returnUrl: deps.billing?.returnUrl ?? null,
    checkoutPaused: deps.billing?.checkoutPaused ?? false,
    logger,
    now,
    sync: billingSync.syncFlow,
  });
  // Prices are read only where POST /upgrade could use them: a Stripe client and a return URL, as Upgrades requires.
  const catalogue = new Catalogue({
    stripe: deps.billing?.returnUrl ? deps.billing.stripe : null,
    logger,
    elapsed: deps.elapsed ?? (() => performance.now()),
  });

  const routes: Route[] = [];
  const route = (
    method: string,
    template: string,
    auth: boolean,
    handler: (c: Ctx) => Promise<Reply>,
    opts: { raw?: boolean } = {},
  ) =>
    routes.push({
      method,
      template,
      auth,
      raw: opts.raw ?? false,
      handler,
      re: new RegExp("^" + template.replace(/\./g, "\\.").replace(/\{\w+\}/g, "([^/]+)") + "$"),
    });

  // The usage request line attributes a request to a team only from here, after membership is established.
  // storePersonal: whether a person's implicit personal team is stored by this request. Feedback passes false, so a
  // report or gap never leaves a person who is in no team with a permanent team they did not ask for.
  const teamFor = async (c: Ctx, storePersonal = c.method !== "GET"): Promise<Team> => {
    const t = await authorizedTeam(c, storePersonal);
    if (SLUG.test(t.slug)) c.resolved.team = t.slug;
    return t;
  };
  const authorizedTeam = async (c: Ctx, storePersonal: boolean): Promise<Team> => {
    const slug = String(c.params[0]);
    const id = c.identity!;
    const t = await stores.teams.getTeam(slug, id.principals);
    const notFound = new ApiError("not_found", "team not found");
    // An expired unclaimed team stops answering; the hourly sweep removes it (src/signup/sweeper.ts).
    if (t) {
      if (isExpired(t, now())) throw notFound;
      return t;
    }
    // A person in no team has a personal team at their own slug, and nowhere else.
    if (slug !== personalSlug(id.id) || isTokenIdentity(id.id)) throw notFound;
    // Listing only the personal team itself means the person's own concurrent request stored it.
    const teams = await stores.teams.listTeams(id.principals);
    if (teams.some((x) => x.slug !== slug)) throw notFound;
    const empty = personalTeam(id.id);
    // Reads (and feedback) answer from the empty team, so people who just sign in leave no record. Any other
    // write stores it first, even when the request is then refused.
    if (!storePersonal) {
      if (!(await stores.teams.teamExists(slug))) return empty;
    } else if ((await stores.teams.createPersonalTeam(empty, userPrincipal(id.id))) === "created") {
      return empty;
    }
    // A team stored at the slug is either our own concurrent create or someone else's; membership decides.
    const created = await stores.teams.getTeam(slug, id.principals);
    if (!created) throw notFound;
    return created;
  };
  const checkList = (t: Team, list: unknown[]): Monitor[] => {
    const monitors = list.map(normalise);
    const { errors, badNetwork } = validate(
      monitors,
      t.channels.map((c) => c.name),
      deps.networks,
    );
    if (errors.length) throw new ApiError("validation_failed", `${errors.length} validation error(s)`, { errors });
    if (badNetwork)
      throw new ApiError("unsupported_network", `network ${badNetwork} is not supported`, { network: badNetwork });
    // Function declarations are shared per address and the incumbent wins (sharedFunctionWrites), so an anonymous
    // team could block other teams' function monitors; it may declare none until it is claimed.
    if (isUnclaimed(t)) {
      const fns = monitors.filter((m) => Array.isArray(m.functions) && m.functions.length > 0);
      if (fns.length) {
        throw new ApiError("validation_failed", `${fns.length} validation error(s)`, {
          errors: fns.map((m) => ({ monitor: String(m.name), field: "functions", message: UNCLAIMED_NO_FUNCTIONS })),
        });
      }
    }
    // Tightened: plan and apply refuse alike a set no store can hold, so fits: true is never followed by a refusal.
    const bytes = monitorSetBytes(monitors);
    if (bytes > MAX_MONITOR_SET_BYTES) {
      throw new ApiError(
        "validation_failed",
        `the monitor set takes ${bytes} bytes stored; the most a team can store is ${MAX_MONITOR_SET_BYTES}`,
      );
    }
    const uncompilable = compileErrors(t.slug, monitors as Monitor[], deps.networks);
    if (uncompilable.length)
      throw new ApiError("validation_failed", `${uncompilable.length} validation error(s)`, { errors: uncompilable });
    return monitors as Monitor[];
  };
  const stale = (current: number) =>
    new ApiError("stale_revision", `team revision is ${current}`, { current_revision: current });
  const monitorSet = (t: Team) => ({ team: t.slug, revision: t.revision, monitors: t.monitors });

  route("GET", "/.well-known/oauth-authorization-server", false, async () => ({
    status: 200,
    body: {
      issuer: deps.oauth.issuer,
      device_authorization_endpoint: deps.oauth.device_authorization_endpoint,
      token_endpoint: deps.oauth.token_endpoint,
      ...(deps.oauth.client_id ? { client_id: deps.oauth.client_id } : {}),
      response_types_supported: OAUTH_RESPONSE_TYPES,
      grant_types_supported: OAUTH_GRANT_TYPES,
      token_endpoint_auth_methods_supported: OAUTH_TOKEN_AUTH_METHODS,
    },
  }));

  // Public reads: the same for everyone, from configuration alone. src/public.ts adds their CORS, OPTIONS and HEAD.
  const publicInfo: PublicInfo = {
    url: deps.oauth.issuer.replace(/\/+$/, ""),
    networks: deps.networks,
    mcp: deps.mcp ?? false,
    signup: Boolean(deps.maxUnclaimedTeams),
    // A Stripe client and a return URL, as Upgrades requires.
    billing: !deps.billing?.returnUrl ? "off" : deps.billing.checkoutPaused ? "paused" : "on",
  };
  const publicRead = (path: string, body: unknown) =>
    route("GET", path, false, async () => ({
      status: 200,
      headers: { "cache-control": PUBLIC_CACHE_CONTROL },
      body,
    }));
  publicRead("/", indexDocument(publicInfo));
  publicRead("/openapi.json", openapiDocument(publicInfo.url));
  publicRead("/plans", plansDocument(publicInfo));

  // Team management. Checks run in the mock's order: membership (404, teamFor), then person-only (422
  // for a team token), then owner (403).
  /**
   * The caller's role: the members their principals match decide. A person owns their personal team only while it
   * is unstored (no members yet); once stored, its roles count as any team's do.
   */
  const roleIn = async (id: Identity, t: Team): Promise<Role> => {
    const members = await stores.teams.members(t.slug);
    if (!isTokenIdentity(id.id) && t.slug === personalSlug(id.id) && members.length === 0) return "owner";
    return callerRole(members, id.principals, isTokenIdentity(id.id));
  };
  /** The acting person, whom the store re-checks inside each owner-only write. */
  const actorOf = (c: Ctx): Actor => ({ user: userPrincipal(c.identity!.id), principals: c.identity!.principals });
  const notOwner = (what: string) => new ApiError("forbidden", `only an owner can ${what}`);
  const summary = (t: Team, role: Role) => ({
    slug: t.slug,
    name: t.name,
    plan: t.plan,
    monitors: { current: t.monitors.length, limit: t.limit },
    role,
    ...(t.claimBy !== undefined ? { claim_by: new Date(t.claimBy).toISOString() } : {}),
    ...(t.deleteAt !== undefined ? { delete_at: new Date(t.deleteAt).toISOString() } : {}),
  });
  const personOnly = (c: Ctx, what: string) => {
    if (isTokenIdentity(c.identity!.id)) {
      throw new ApiError("validation_failed", `team tokens cannot ${what}; sign in as a person`);
    }
  };
  const ownerOnly = async (c: Ctx, t: Team, what: string) => {
    personOnly(c, what);
    if ((await roleIn(c.identity!, t)) !== "owner") throw notOwner(what);
  };
  const inviteNotFound = () => new ApiError("not_found", "invite not found");

  route("GET", "/v1/me", true, async (c) => {
    const id = c.identity!;
    const stored = (await stores.teams.listTeams(id.principals)).filter((t) => !isExpired(t, now()));
    const teams = stored.length === 0 && !isTokenIdentity(id.id) ? [personalTeam(id.id)] : stored;
    return {
      status: 200,
      body: {
        user: { id: id.id, email: id.email },
        teams: await Promise.all(teams.map(async (t) => summary(t, await roleIn(id, t)))),
      },
    };
  });

  /**
   * Why a team cannot be deleted now, or null: monitors still alerting, a live subscription, or an upgrade still
   * settling. With `cancelling` (the caller asks Stripe about the subscriptions itself) a live subscription is not a
   * problem. The billing record read is returned too: the store deletes only at its version, so a change after this
   * check is caught.
   */
  const deletionBlocker = async (t: Team, opts: { cancelling?: boolean } = {}) => {
    const billing = await stores.billing.get(t.slug);
    const current = billing.currentAttemptId ? await stores.billing.getAttempt(t.slug, billing.currentAttemptId) : null;
    const liveSubscription = billing.ownerSubscriptionId !== null && isLive(billing.ownerStatus);
    const problem = t.monitors.length
      ? `the team has ${t.monitors.length} monitor(s); prune them first`
      : liveSubscription && !opts.cancelling
        ? "the team has a live subscription; cancel it in the billing portal first"
        : current && !isTerminal(current.state)
          ? "an upgrade is in progress; let it finish first (dalmatian upgrade status)"
          : null;
    return { billing, problem };
  };

  /** Account deletion refuses a team someone else has joined since its checks: a 500, and a retry checks again. */
  const assertOnlyMember = async (slug: string, me: string) => {
    if ((await stores.teams.members(slug)).some((m) => m.principal !== me)) {
      throw new Error(`team ${slug} gained a member while the account was being closed`);
    }
  };

  /** Stripe for a deletion, within one request's budget; 503 on a deployment without billing. */
  const deletionStripe = () => {
    if (!deps.billing) {
      throw new ApiError("internal", "billing is not configured on this deployment", undefined, { status: 503 });
    }
    return deps.billing.stripe.bounded(REQUEST_BUDGET_MS);
  };

  /**
   * What Stripe itself still holds for each of these teams, whatever status is recorded here. Read before a deletion
   * writes anything: when Stripe cannot answer, it is a 503 and nothing is deleted.
   */
  const readSubscriptions = async (what: string, stripe: StripeClient, billed: BillingRecord[]) => {
    const subscriptions: TeamSubscriptions[] = [];
    try {
      for (const b of billed) subscriptions.push(await readTeamSubscriptions(stripe, b));
    } catch (e) {
      logger.error(`${what}: Stripe could not say what still bills`, { detail: (e as Error).message });
      throw new ApiError("internal", "the subscriptions could not be read; nothing was deleted, try again", undefined, {
        status: 503,
      });
    }
    return subscriptions;
  };

  /**
   * Runs a team being deleted's queued Stripe follow-ups (pendingActions), for example the cancel of a superseded
   * unpaid or paused subscription. Each is idempotent, so a retry runs whatever is still queued again. A failure is a
   * plain error (500); a deployment without billing cannot run them (503).
   */
  const runPendingActions = async (slug: string) => {
    const ran = await billingSync.runPendingActions(deletionStripe(), slug);
    if (ran) logger.info("team deletion: ran queued billing actions", { team: slug, actions: ran });
  };

  /**
   * Deletes what is left once the tombstone hides a team (src/team-deletion.ts), the acting person's membership last:
   * until then deletedTeams names the team to that person, so sending the same request again finishes a deletion that
   * failed here.
   */
  const finish = (slug: string, me: string) => finishDeletion(stores, slug, { at: now(), last: me });

  /**
   * Tombstones a team at the revision and billing version its checks read, reading and checking again up to three
   * times when either moves, then removes what it held (finish).
   *
   * With `onlyMember` (account deletion), the team must still have that person as its only member, also at the moment
   * the tombstone is written, a team that is not theirs any more is left alone, and every refusal is a plain error, a 500 the client sends
   * again: a Stripe cancel or another team's history may already be gone, so a 409 would wrongly read as "nothing
   * written". `forget` drops the tombstone's name and creator.
   *
   * With `endBilling` (a team deleted by its owner), the recorded billing status decides nothing: once nothing else
   * stands in the way, endBilling asks Stripe, and refuses by throwing or ends what it finds. True means it wrote, so
   * every check runs again: the tombstone is written only at a billing version for which Stripe held nothing open.
   *
   * The team's queued Stripe follow-ups (billing pendingActions) run first, since a tombstone is never synced again:
   * the tombstone is written only at a billing version with none queued. A failed action is a 500 with nothing more
   * written, and stays queued for the retry.
   */
  const deleteTeamAt = async (
    slug: string,
    actor: Actor,
    opts: { forget?: boolean; onlyMember?: string; endBilling?: (billing: BillingRecord) => Promise<boolean> },
  ) => {
    const { endBilling, ...how } = opts;
    const closing = opts.onlyMember;
    // Ending the subscriptions and running the queue each take a pass of their own there.
    const passes = endBilling ? 5 : 3;
    for (let attempt = 1; ; attempt++) {
      const t = await stores.teams.getTeam(slug, closing ? [closing] : [...actor.principals]);
      if (!t) {
        if (closing) return;
        throw new ApiError("not_found", "team not found");
      }
      if (closing) await assertOnlyMember(slug, closing);
      let { billing, problem } = await deletionBlocker(t, { cancelling: endBilling !== undefined });
      if (problem) {
        if (closing) throw new Error(`team ${slug} changed while the account was being closed: ${problem}`);
        throw new ApiError("team_not_empty", problem);
      }
      if (endBilling && (await endBilling(billing))) {
        if (attempt >= passes) throw new Error(`team ${slug} kept changing during delete`);
        continue;
      }
      if (billing.pendingActions.length) {
        await runPendingActions(slug);
        // Completing them moved the billing version; the tombstone is written at the version read after them, and with
        // endBilling only once Stripe has been asked again.
        ({ billing, problem } = await deletionBlocker(t));
        if (problem || billing.pendingActions.length || endBilling) {
          if (attempt >= passes) throw new Error(`team ${slug} kept changing during delete`);
          continue;
        }
      }
      const r = await stores.teams.deleteTeam(slug, t.revision, billing.version, actor, how);
      if (r === "forbidden") {
        // For account deletion, only if the person lost ownership since the checks.
        if (closing) throw new Error(`the closing person no longer owns team ${slug}`);
        throw notOwner("delete the team");
      }
      if (r === "deleted") break;
      if (attempt >= passes) throw new Error(`team ${slug} kept changing during delete`);
    }
    await finish(slug, actor.user);
  };

  // Account deletion. Every refusal comes before any write. The writes then go: Stripe first, so no paid
  // plan outlives the account; then, team by team, the alert history, feedback and billing email before the
  // tombstone, so a retry after a failure still finds the team; then the memberships the person leaves; and the
  // sign-in identity last, so a failure anywhere earlier leaves a person who can sign in and send the request again.
  // A refusal after the first write is a plain error (500): the client sends the same request again.
  route("DELETE", "/v1/me", true, async (c) => {
    personOnly(c, "close an account");
    const id = c.identity!;
    const body = parseAccountDeleteBody(c.body);
    const personal = personalSlug(id.id);
    if (body.confirm !== personal) {
      throw new ApiError(
        "confirmation_required",
        `to close the account, send confirm with your personal team's slug, ${personal}`,
      );
    }
    const me = userPrincipal(id.id);
    const actor = actorOf(c);

    // Only the person's own memberships: a team reached through an organization is not theirs to delete or leave.
    const teams = (await stores.teams.listTeams([me])).filter((t) => !isExpired(t, now()));
    // The membership listing is eventually consistent: a personal team stored seconds ago may not be in it yet. Read
    // the personal slug directly (a consistent read) so it is sorted with the rest before the checks below.
    let personalStored = teams.some((t) => t.slug === personal);
    if (!personalStored && (await stores.teams.teamExists(personal))) {
      personalStored = true;
      const t = await stores.teams.getTeam(personal, [me]);
      if (t && !isExpired(t, now())) teams.push(t);
    }
    // Teams an earlier request deleted without finishing.
    const unfinished = await stores.teams.deletedTeams(me, [personal]);
    const remove: Team[] = [];
    const leave: string[] = [];
    const lastOwner: string[] = [];
    for (const t of teams) {
      const members = await stores.teams.members(t.slug);
      const mine = members.find((m) => m.principal === me);
      if (!mine) continue;
      const others = members.filter((m) => m.principal !== me);
      if (others.length === 0) {
        remove.push(t);
        continue;
      }
      const owns = (mine.role ?? "owner") === "owner";
      const otherOwner = others.some((m) => m.principal.startsWith("user:") && (m.role ?? "owner") === "owner");
      if (owns && !otherOwner) lastOwner.push(t.slug);
      else leave.push(t.slug);
    }
    if (lastOwner.length) {
      throw new ApiError(
        "last_owner",
        `you are the last owner of ${lastOwner.join(", ")}, which other people belong to; make another member an ` +
          "owner, or remove the other members, first",
        { teams: lastOwner },
      );
    }

    const notEmpty: string[] = [];
    const billed: BillingRecord[] = [];
    let why = "";
    for (const t of remove) {
      const { problem, billing } = await deletionBlocker(t, { cancelling: true });
      if (problem) {
        notEmpty.push(t.slug);
        why ||= `${t.slug}: ${problem}`;
      }
      if (billing.customerId !== null || billing.ownerSubscriptionId !== null || billing.pendingActions.length)
        billed.push(billing);
    }
    if (notEmpty.length) throw new ApiError("team_not_empty", why, { teams: notEmpty });
    if (billed.length && !deps.billing) {
      throw new ApiError("internal", "billing is not configured on this deployment", undefined, { status: 503 });
    }
    // The one place that decides whether this deployment can delete sign-in identities.
    const directory = deps.directory ?? null;
    let inDirectory = WORKOS_USER_ID.test(id.id);
    if (inDirectory) {
      try {
        if (!directory) throw new Error("no identity directory client (LOOKOUT_WORKOS_API_KEY)");
        inDirectory = await directory.hasUser(id.id);
      } catch (e) {
        logger.error("account deletion: the identity directory is not ready", { detail: (e as Error).message });
        throw new ApiError("internal", "account deletion is not configured on this deployment", undefined, {
          status: 503,
        });
      }
      // No such user. With a deleted personal team and no other team, an earlier request got this far and deleted it.
      // Otherwise the key is most likely for another WorkOS environment: going on would delete everything but the
      // person's sign-in and call that done.
      if (!inDirectory && (remove.length > 0 || leave.length > 0 || !unfinished.includes(personal))) {
        logger.error("account deletion: WorkOS has no such user; is the key for this environment?");
        throw new ApiError(
          "internal",
          "your sign-in was not found, so nothing was deleted; try again later",
          undefined,
          {
            status: 503,
          },
        );
      }
    }
    // The last check, since it calls Stripe: what Stripe itself still holds for these teams, whatever status is
    // recorded here. If it cannot answer, nothing is deleted.
    const stripe = deps.billing?.stripe.bounded(REQUEST_BUDGET_MS);
    const subscriptions = await readSubscriptions("account deletion", stripe!, billed);
    const unended = subscriptions.filter((x) => x.unended.length).map((x) => x.team);
    if (unended.length && body.cancel_subscription !== true) {
      throw new ApiError(
        "subscription_active",
        `closing the account cancels the subscription on ${unended.join(", ")} now, with no refund, and the rest of ` +
          "the paid period is lost; send cancel_subscription: true to go ahead",
        { teams: unended },
      );
    }

    // 1. Stripe: cancel at once (no proration, no refund), then sync, so the billing item is no longer live. Then
    // every team's queued follow-ups (pendingActions), before any history goes; deleteTeamAt runs any queued since.
    let canceled = 0;
    for (const x of subscriptions) {
      const n = await endTeamSubscriptions({ stripe: stripe!, store: stores.billing, sync: billingSync }, x, () =>
        assertOnlyMember(x.team, me),
      );
      if (n) logger.info("account deletion: canceled subscriptions", { team: x.team, subscriptions: x.unended });
      canceled += n;
    }
    for (const x of subscriptions) await runPendingActions(x.team);

    // What an earlier request left behind its tombstones.
    for (const slug of unfinished) await finish(slug, me);

    // 2. Each team the person alone belongs to, and the personal slug when nothing at all is stored there (a personal
    // team that was never stored still has feedback). A personal team stored there that the person no longer
    // belongs to is someone else's now, and a tombstone there is already deleted: of those, only the person's own
    // feedback goes.
    const slugs = remove.map((t) => t.slug);
    if (!remove.some((t) => t.slug === personal) && !leave.includes(personal)) {
      if (personalStored) await stores.feedback.deleteSubmissions(personal, id.id);
      else slugs.push(personal);
    }
    for (const slug of slugs) {
      // Someone who joined since the checks would lose the history below: refuse before writing anything there.
      await assertOnlyMember(slug, me);
      await stores.alerts.deleteAll(slug);
      await stores.feedback.deleteSubmissions(slug, null);
      await stores.billing.clearBillingEmail(slug);
      await deleteTeamAt(slug, actor, { forget: true, onlyMember: me });
    }

    // 3. The person's own feedback in the teams they leave and a billing email no longer needed, then the memberships.
    for (const slug of leave) {
      await stores.feedback.deleteSubmissions(slug, id.id);
      // The payer's email may be this person's. A team whose subscription has not ended still needs its payer's
      // contact; the sync that ends it deletes the email then (decideSync).
      const billing = await stores.billing.get(slug);
      if (billing.ownerSubscriptionId === null || hasEnded(billing.ownerStatus)) {
        await stores.billing.clearBillingEmail(slug);
      }
      const r = await stores.teams.removeMember(slug, me, actor);
      // Only if the other owner left since the checks; writes are done by now, so a 500 and a retry checks again.
      if (r === "last_owner") throw new Error(`the closing person became the last owner of ${slug}`);
    }

    // 4. The sign-in identity, last.
    if (inDirectory) await directory!.deleteUser(id.id);
    logger.info("account deleted", { deleted: slugs.length, left: leave.length, canceled });
    return { status: 204 };
  });

  // The only unauthenticated write. The caller is identified by the transport's source address alone; the request
  // line carries neither it nor the token (finish logs labels, never the body or the address). Registered raw and
  // the body never read: it takes none, and a parse error would be a response the contract does not list.
  route(
    "POST",
    "/v1/signup",
    false,
    async (c) => {
      const cap = deps.maxUnclaimedTeams;
      if (!cap) throw new ApiError("rate_limited", "sign-up is closed", { reason: "cap" });
      // Not counted against any address, so refused as the per-address limit is.
      if (!c.sourceIp) throw new ApiError("rate_limited", "sign-up needs a source address", { reason: "ip" });
      const at = now();
      const team = newUnclaimedTeam(at);
      const { id, secret, value } = newToken();
      const record = {
        id,
        team: team.slug,
        name: "signup",
        secretHash: hashSecret(secret),
        createdBy: "signup",
        createdAt: at,
        expiresAt: at + DEFAULT_TOKEN_DAYS * DAY,
        revokedAt: null,
      };
      const window = signupWindow(c.sourceIp, at, deps.signupWindowMs ?? DEFAULT_SIGNUP_WINDOW_MS);
      const r = await stores.teams.createUnclaimedTeam(team, record, {
        ipKey: window.key,
        ipMax: deps.signupsPerAddress ?? DEFAULT_SIGNUPS_PER_ADDRESS,
        ipTtl: window.expiresAt,
        cap,
      });
      if (r !== "created") {
        const reason = r === "cap" ? "cap" : "ip";
        if (r === "cap") warn(logger, "sign-up refused: the cap on unclaimed teams is reached", { reason, cap });
        throw new ApiError("rate_limited", `too many sign-ups (${reason} limit); try again later`, { reason });
      }
      return {
        status: 201,
        body: { team: summary({ ...team, revision: 0, monitors: [], channels: [] }, "member"), token: value },
      };
    },
    { raw: true },
  );

  route("POST", "/v1/teams", true, async (c) => {
    personOnly(c, "create teams");
    const id = c.identity!;
    const { name, slug: given } = parseTeamCreateBody(c.body);
    const slug = given ?? slugFromName(name);
    if (!validSlug(slug)) throw new ApiError("validation_failed", "the name gives no usable slug; pass slug");
    if (slug.startsWith(PERSONAL_PREFIX)) {
      throw new ApiError("validation_failed", `slugs starting ${PERSONAL_PREFIX} are reserved for personal teams`);
    }
    if (UNCLAIMED_SLUG.test(slug)) {
      throw new ApiError("validation_failed", "slugs of a- and 32 hex characters are reserved for unclaimed teams");
    }
    const team = { slug, name, plan: PERSONAL_PLAN.id, limit: PERSONAL_PLAN.limit };
    const r = await stores.teams.createTeam(team, userPrincipal(id.id), id.id, MAX_CREATED_TEAMS, now());
    if (r === "exists") throw new ApiError("validation_failed", `slug ${slug} is taken`);
    if (r === "limit") {
      throw new ApiError(
        "quota_exceeded",
        `a person can have created at most ${MAX_CREATED_TEAMS} teams; delete one first`,
      );
    }
    return { status: 201, body: summary({ ...team, revision: 0, monitors: [], channels: [] }, "owner") };
  });

  // The caller is not a member yet, so this route does not use teamFor. Whatever is wrong with the slug or the
  // token, the answer is the same 404.
  route("POST", "/v1/teams/{team}/claim", true, async (c) => {
    personOnly(c, "claim an account");
    const { token: value } = parseClaimBody(c.body);
    const slug = String(c.params[0]);
    const notFound = () => new ApiError("not_found", "team not found");
    const at = now();
    const parsed = parseToken(value);
    const token = parsed && (await stores.tokens.getToken(parsed.id));
    if (!parsed || !token || token.team !== slug || token.revokedAt !== null || token.expiresAt <= at) throw notFound();
    if (!secretMatches(parsed.secret, token.secretHash)) throw notFound();
    // claimTeam refuses a team that is missing, already claimed or past delete_at. Its one transaction also revokes
    // the account's tokens, so no claimed team keeps one and no refused claim costs an account its only way in.
    const r = await stores.teams.claimTeam(
      slug,
      token.id,
      c.identity!.id,
      { plan: PERSONAL_PLAN.id, limit: PERSONAL_PLAN.limit },
      MAX_CREATED_TEAMS,
      at,
    );
    if (r === "not_found") throw notFound();
    if (r === "limit") {
      throw new ApiError(
        "quota_exceeded",
        `a person can have created at most ${MAX_CREATED_TEAMS} teams; delete one first`,
      );
    }
    const claimed = await stores.teams.getTeam(slug, c.identity!.principals);
    if (!claimed) throw notFound();
    c.resolved.team = slug;
    return {
      status: 200,
      body: { ...summary(claimed, "owner"), signup_token: { revoked: true, next: claimedNext(slug) } },
    };
  });

  route("PATCH", "/v1/teams/{team}", true, async (c) => {
    const t = await teamFor(c);
    await ownerOnly(c, t, "rename the team");
    const { name } = parseTeamUpdateBody(c.body);
    const r = await stores.teams.renameTeam(t.slug, name, actorOf(c));
    if (r === "forbidden") throw notOwner("rename the team");
    if (r === "not_found") throw new ApiError("not_found", "team not found");
    return { status: 200, body: summary({ ...t, name }, "owner") };
  });

  route("DELETE", "/v1/teams/{team}", true, async (c) => {
    const me = userPrincipal(c.identity!.id);
    const slug = String(c.params[0]);
    const cancel = parseTeamDeleteBody(c.body).cancel_subscription === true;
    if (!isTokenIdentity(c.identity!.id) && (await stores.teams.deletedTeams(me)).includes(slug)) {
      // An earlier request deleted the team and failed before everything it held was gone.
      await finish(slug, me);
      return { status: 204 };
    }
    const t = await teamFor(c);
    await ownerOnly(c, t, "delete the team");
    if (t.slug.startsWith(PERSONAL_PREFIX))
      throw new ApiError("validation_failed", "a personal team cannot be deleted");

    // A team still alerting cannot go, nor one with an upgrade in progress: prune, or let the upgrade settle first.
    // Then Stripe says what still bills: refused, unless the owner asked to cancel it.
    let writing = false;
    /** Before each write to Stripe: a delete that would be refused for another reason cancels nothing. */
    const stillDeletable = async () => {
      const current = await teamFor(c);
      await ownerOnly(c, current, "delete the team");
      const { problem } = await deletionBlocker(current, { cancelling: true });
      if (problem) throw new ApiError("team_not_empty", problem);
      writing = true;
    };
    const endBilling = async (billing: BillingRecord): Promise<boolean> => {
      if (billing.customerId === null && billing.ownerSubscriptionId === null) return false;
      const stripe = deletionStripe();
      const [found] = await readSubscriptions("team deletion", stripe, [billing]);
      // A superseded subscription whose cancel is queued ends with the queue, so it asks nothing of the owner.
      const queued = billing.pendingActions.flatMap((a) =>
        a.kind === "cancel_subscription" ? [a.subscriptionId] : [],
      );
      const unended = found.unended.filter((id) => !queued.includes(id));
      if (unended.length && !cancel) {
        throw new ApiError(
          "subscription_active",
          "the team has a subscription that has not ended; cancel it in the billing portal and delete the team once " +
            "it has ended, or send cancel_subscription: true to cancel it now, with no refund: the rest of the paid " +
            "period is lost",
          { teams: [t.slug] },
        );
      }
      if (!unended.length && !found.ownerToSync) return false;
      const n = await endTeamSubscriptions(
        { stripe, store: stores.billing, sync: billingSync },
        { ...found, unended },
        stillDeletable,
      );
      if (n) logger.info("team deletion: canceled subscriptions", { team: t.slug, subscriptions: unended });
      return true;
    };
    try {
      await deleteTeamAt(t.slug, actorOf(c), { endBilling });
    } catch (e) {
      // A refusal reads as "nothing written". After a cancel it is a 500, and the same request checks again.
      if (writing && e instanceof ApiError) {
        throw new Error(`team ${t.slug} changed after its subscription was canceled: ${e.message}`);
      }
      throw e;
    }
    return { status: 204 };
  });

  route("GET", "/v1/teams/{team}/members", true, async (c) => {
    const t = await teamFor(c);
    return { status: 200, body: { members: (await stores.teams.members(t.slug)).map(memberView) } };
  });

  route("PATCH", "/v1/teams/{team}/members/{principal}", true, async (c) => {
    const t = await teamFor(c);
    await ownerOnly(c, t, "change roles");
    const principal = c.params[1];
    if (!(await stores.teams.members(t.slug)).some((m) => m.principal === principal)) {
      throw new ApiError("not_found", "member not found");
    }
    const { role } = parseMemberUpdateBody(c.body);
    const r = await stores.teams.setRole(t.slug, principal, role, now(), actorOf(c));
    if (r === "forbidden") throw notOwner("change roles");
    if (r === "not_found") throw new ApiError("not_found", "member not found");
    if (r === "last_owner") {
      throw new ApiError("validation_failed", "a team keeps at least one owner; make someone else an owner first");
    }
    const m = (await stores.teams.members(t.slug)).find((x) => x.principal === principal);
    if (!m) throw new ApiError("not_found", "member not found");
    return { status: 200, body: memberView(m) };
  });

  route("DELETE", "/v1/teams/{team}/members/{principal}", true, async (c) => {
    const t = await teamFor(c);
    personOnly(c, "remove members");
    const principal = c.params[1];
    if (!(await stores.teams.members(t.slug)).some((m) => m.principal === principal)) {
      throw new ApiError("not_found", "member not found");
    }
    // Anyone may leave as themselves; removing anyone else, the organization a session came through included,
    // takes an owner. The store checks the same rule again inside the removal.
    const actor = actorOf(c);
    if (principal !== actor.user && (await roleIn(c.identity!, t)) !== "owner") {
      throw notOwner("remove another member");
    }
    const r = await stores.teams.removeMember(t.slug, principal, actor);
    if (r === "forbidden") throw notOwner("remove another member");
    if (r === "not_found") throw new ApiError("not_found", "member not found");
    if (r === "last_owner") {
      throw new ApiError("validation_failed", "a team keeps at least one owner; make someone else an owner first");
    }
    return { status: 204 };
  });

  route("GET", "/v1/teams/{team}/invites", true, async (c) => {
    const t = await teamFor(c);
    await ownerOnly(c, t, "list invites");
    return { status: 200, body: { invites: (await stores.teams.listInvites(t.slug, now())).map(inviteView) } };
  });

  route("POST", "/v1/teams/{team}/invites", true, async (c) => {
    const t = await teamFor(c);
    await ownerOnly(c, t, "invite people");
    const { role, label } = parseInviteCreateBody(c.body);
    const { id, secret, code } = newInvite();
    const createdAt = now();
    const record = {
      id,
      team: t.slug,
      role: role ?? ("member" as const),
      label: label ?? null,
      secretHash: hashSecret(secret),
      createdBy: c.identity!.id,
      createdAt,
      expiresAt: createdAt + INVITE_DAYS * DAY,
    };
    const created = await stores.teams.createInvite(record, MAX_OPEN_INVITES, createdAt, actorOf(c));
    if (created === "forbidden") throw notOwner("invite people");
    if (created === "limit") {
      throw new ApiError(
        "quota_exceeded",
        `a team can have at most ${MAX_OPEN_INVITES} open invites; revoke one first`,
      );
    }
    return { status: 201, body: { ...inviteView(record), code } };
  });

  route("DELETE", "/v1/teams/{team}/invites/{id}", true, async (c) => {
    const t = await teamFor(c);
    await ownerOnly(c, t, "revoke invites");
    const id = c.params[1];
    // A fixed message: the id could be a pasted code.
    const r = INVITE_ID.test(id) ? await stores.teams.revokeInvite(t.slug, id, now(), actorOf(c)) : "not_found";
    if (r === "forbidden") throw notOwner("revoke invites");
    if (r === "not_found") throw inviteNotFound();
    return { status: 204 };
  });

  route("POST", "/v1/invites/accept", true, async (c) => {
    personOnly(c, "accept invites");
    const id = c.identity!;
    const { code } = parseInviteAcceptBody(c.body);
    const parsed = parseInvite(code);
    const at = now();
    const invite = parsed ? await stores.teams.getInvite(parsed.id) : null;
    // One answer for every failure, so a caller learns nothing about an id from its code.
    if (!parsed || !invite || !secretMatches(parsed.secret, invite.secretHash) || invite.expiresAt <= at) {
      throw inviteNotFound();
    }
    if ((await stores.teams.acceptInvite(invite, actorOf(c), at)) === "not_found") throw inviteNotFound();
    const t = await stores.teams.getTeam(invite.team, id.principals);
    if (!t) throw inviteNotFound();
    return { status: 200, body: summary(t, await roleIn(id, t)) };
  });

  route("GET", "/v1/schema", true, async () => ({ status: 200, body: schema }));

  route("GET", "/v1/teams/{team}/channels", true, async (c) => ({
    status: 200,
    body: { channels: (await teamFor(c)).channels },
  }));

  route("POST", "/v1/teams/{team}/channels", true, async (c) => {
    const t = await teamFor(c);
    const { name, type, secret } = parseChannelBody(c.body);
    // A webhook channel makes Dalmatian POST to a URL of the caller's choice; an anonymous team names a provider only.
    if (isUnclaimed(t) && type !== "discord" && type !== "slack") {
      throw new ApiError("validation_failed", UNCLAIMED_CHANNEL_TYPES);
    }
    const signingKey = type === "webhook" ? newSigningKey() : undefined;
    const stored = signingKey ? packWebhookSecret(secret, signingKey) : secret;
    const encrypted = await cipher.encrypt(stored, { team: t.slug, channel: name });
    // The store refuses a ciphertext over MAX_SECRET_CIPHERTEXT_BYTES; the secret's length cap keeps it under.
    const added = await stores.teams.addChannel(t.slug, { name, type }, encrypted);
    // Deleted while the secret was being encrypted: the team is gone, as the next request would say.
    if (added === "gone") throw new ApiError("not_found", "team not found");
    if (added === "exists") throw new ApiError("validation_failed", channelExists(name));
    if (added === "limit") {
      throw new ApiError("validation_failed", CHANNELS_FULL);
    }
    // The only time the key is shown.
    return { status: 201, body: { name, type, ...(signingKey ? { signing_key: signingKey } : {}) } };
  });

  route("DELETE", "/v1/teams/{team}/channels/{name}", true, async (c) => {
    const t = await teamFor(c);
    const name = c.params[1];
    const r = await stores.teams.deleteChannel(t.slug, name);
    if (r === "not_found") throw new ApiError("not_found", `channel ${name} not found`);
    if (r === "in_use") throw new ApiError("validation_failed", `channel ${name} is used by a monitor`);
    return { status: 204 };
  });

  // A test alert, so a person can see a channel work during setup instead of waiting for a real event. Any
  // member may send one, team tokens included, so an agent can offer it right after the first apply. Sent straight to
  // the channel (alerts/test-alert.ts): no alert history, no dedupe records, nothing on the bus. What the destination
  // answered comes back as a 200 either way, so the caller can say why a send failed.
  route("POST", "/v1/teams/{team}/channels/{name}/test", true, async (c) => {
    const t = await teamFor(c);
    const name = c.params[1];
    const { monitor } = parseChannelTestBody(c.body);
    const channel = t.channels.find((x) => x.name === name);
    if (!channel) throw new ApiError("not_found", `channel ${name} not found`);
    const m = monitor === undefined ? undefined : t.monitors.find((x) => x.name === monitor);
    if (monitor !== undefined && !m) throw new ApiError("not_found", `monitor ${monitor} not found`);
    if (m && !m.channels.includes(name)) {
      throw new ApiError("validation_failed", `monitor ${monitor} does not alert channel ${name}`);
    }
    const at = now();
    if (!(await stores.teams.takeTestSend(t.slug, at, MAX_TEST_SENDS_PER_MINUTE))) {
      const wait = Math.ceil((TEST_SEND_WINDOW_MS - (at % TEST_SEND_WINDOW_MS)) / 1000);
      throw new ApiError(
        "rate_limited",
        `a team can send at most ${MAX_TEST_SENDS_PER_MINUTE} test alerts a minute; try again in ${wait}s`,
        undefined,
        { headers: { "retry-after": String(wait) } },
      );
    }
    // Deleted since the team was read: not found, as the next request would say.
    const secret = await stores.teams.channelSecret(t.slug, name);
    if (secret === null) throw new ApiError("not_found", `channel ${name} not found`);
    const outcome = await sendTestAlert(
      { name, type: channel.type, secret },
      {
        team: t.slug,
        ...(monitor !== undefined ? { monitor } : {}),
        network: m?.network ?? deps.networks[0] ?? "",
        at: new Date(at).toISOString(),
      },
      { cipher, sinks: channelSinks() },
    );
    // Labels and the classified error only: never the URL.
    logger.info("test alert sent", { team: t.slug, type: channel.type, ...outcome });
    return { status: 200, body: outcome };
  });

  // Team tokens. Only a person may issue, list or revoke them: a token cannot mint
  // or revoke tokens, so a leaked token cannot entrench itself.
  const personFor = (c: Ctx) => {
    if (isTokenIdentity(c.identity!.id)) {
      throw new ApiError(
        "validation_failed",
        "team tokens cannot issue, list or revoke team tokens; sign in as a person",
      );
    }
  };

  route("POST", "/v1/teams/{team}/tokens", true, async (c) => {
    const t = await teamFor(c);
    personFor(c);
    const { name, expires_in_days } = parseTokenBody(c.body);
    const { id, secret, value } = newToken();
    const createdAt = now();
    const record = {
      id,
      team: t.slug,
      name,
      secretHash: hashSecret(secret),
      createdBy: c.identity!.id,
      createdAt,
      expiresAt: createdAt + (expires_in_days ?? DEFAULT_TOKEN_DAYS) * DAY,
      revokedAt: null,
    };
    const issued = await stores.tokens.issueToken(record, MAX_LIVE_TOKENS_PER_TEAM);
    if (issued === "gone") throw new ApiError("not_found", "team not found");
    if (issued === "limit") {
      throw new ApiError(
        "quota_exceeded",
        `a team can have at most ${MAX_LIVE_TOKENS_PER_TEAM} unrevoked tokens; revoke one first`,
      );
    }
    return { status: 201, body: { ...tokenView(record), token: value } };
  });

  route("GET", "/v1/teams/{team}/tokens", true, async (c) => {
    const t = await teamFor(c);
    personFor(c);
    return { status: 200, body: { tokens: (await stores.tokens.listTokens(t.slug)).map(tokenView) } };
  });

  route("DELETE", "/v1/teams/{team}/tokens/{id}", true, async (c) => {
    const t = await teamFor(c);
    personFor(c);
    const id = c.params[1];
    // Check the shape first: an overlong id would otherwise fail as a storage key, not as not found.
    if (!TOKEN_ID.test(id) || (await stores.tokens.revokeToken(t.slug, id, now())) === "not_found") {
      throw new ApiError("not_found", "token not found");
    }
    return { status: 204 };
  });

  // The plan catalogue: any bearer the API accepts, a person in no team and a team token included. It names no
  // team, so it reads no membership.
  route("GET", "/v1/plans", true, async () => {
    const { plans, maxAge } = await catalogue.list();
    return { status: 200, headers: { "cache-control": plansCacheControl(maxAge) }, body: { plans } };
  });

  // Upgrades and the Billing Portal. Any member may start or follow an upgrade, team tokens included:
  // only a person on Stripe's page can pay. Only a person may open the portal, which shows the card's last four
  // digits and can cancel the subscription.
  route("POST", "/v1/teams/{team}/upgrade", true, async (c) => {
    const t = await teamFor(c);
    if (isUnclaimed(t)) throw new ApiError("validation_failed", "claim the account first: dalmatian claim");
    const plan = parseUpgradeBody(c.body);
    return { status: 201, body: upgradeView(await upgrades.start(t.slug, plan, c.identity!.id, c.identity!.email)) };
  });

  route("GET", "/v1/teams/{team}/upgrade", true, async (c) => {
    let t = await teamFor(c);
    const attempt = await upgrades.status(t.slug);
    // Resolving the attempt may have synced a paid subscription and changed the plan: report the plan after it.
    if (attempt?.state === "complete") t = await teamFor(c);
    // Read after resolving the attempt, which may have synced; any member may see it (no card or invoice detail).
    const subscription = subscriptionView(await stores.billing.get(t.slug));
    return {
      status: 200,
      body: { plan: t.plan, limit: t.limit, upgrade: attempt ? upgradeView(attempt) : null, subscription },
    };
  });

  route("POST", "/v1/teams/{team}/billing-portal", true, async (c) => {
    const t = await teamFor(c);
    // Owners only: the portal cancels the subscription and shows the card. Starting an upgrade stays open
    // to any member, since only a person on Stripe's page can pay.
    await ownerOnly(c, t, "open the billing portal");
    return { status: 200, body: { url: await upgrades.portal(t.slug) } };
  });

  route("GET", "/v1/teams/{team}/monitors", true, async (c) => ({ status: 200, body: monitorSet(await teamFor(c)) }));

  route("POST", "/v1/teams/{team}/plan", true, async (c) => {
    const t = await teamFor(c);
    const { base_revision, monitors, lookback } = parsePlanBody(c.body);
    if (base_revision !== t.revision) throw stale(t.revision);
    const next = checkList(t, monitors);
    await sharedFunctionWrites(stores.teams, t, next);
    const { changes, unchanged, touched } = diff(t.monitors, next);
    // Plan ids are random handles; the store remembers what each was issued for.
    const plan_id = randomBytes(16).toString("hex");
    await stores.plans.put({
      id: plan_id,
      caller: c.identity!.id,
      team: t.slug,
      baseRevision: t.revision,
      listKey: sha256(listKey(monitors)),
      expiresAt: now() + deps.planTtlMs,
    });
    const backtest = await backtester.run(
      t,
      next.filter((m) => touched.includes(m.name)),
      lookback,
    );
    return {
      status: 200,
      body: {
        plan_id,
        base_revision: t.revision,
        changes,
        unchanged,
        backtest,
        usage: { monitors: { current: t.monitors.length, after: next.length, limit: t.limit } },
        fits: t.limit === null || next.length <= t.limit,
      },
    };
  });

  /**
   * Sends the compile trigger for a stored revision. On failure the revision stays stored and
   * the trigger is unconfirmed (SQS may have accepted some or all of it): the caller gets a 500
   * (code internal) carrying details.current_revision, and recovers by planning and applying at
   * the current revision (a no-change apply re-sends every served network). The log names the
   * revision and networks for an operator; the cause stays in the log.
   */
  async function queueCompile(queue: ApplyQueue, team: string, revision: number, before: Monitor[], after: Monitor[]) {
    const messages = applyMessages(team, revision, deps.networks, before, after);
    try {
      await queue.send(messages);
    } catch (e) {
      logger.error("compile trigger not queued", {
        team,
        revision,
        networks: messages.map((m) => m.network),
        detail: (e as Error)?.message ?? String(e),
      });
      throw new ApiError(
        "internal",
        `revision ${revision} is stored but its compile trigger was not confirmed queued; read the monitors, then plan and apply at the current revision to re-queue it`,
        { current_revision: revision },
      );
    }
  }

  /**
   * After an apply: a deleted monitor's last-alert date goes with it. A created one's name may have been used before,
   * so a date left there (an alert in flight when that monitor was deleted, or a failure here) goes too. The apply is
   * already stored, so a failure is only logged. Never rejects.
   */
  async function forgetLastAlerts(team: string, monitors: string[]): Promise<void> {
    const failure = await bestEffort(() => stores.alerts.forgetLastAlerts(team, monitors), FORGET_WAIT_MS);
    if (failure) warn(logger, "last alert dates not removed", { team, kind: failure.name });
  }

  route("PUT", "/v1/teams/{team}/monitors", true, async (c) => {
    const t = await teamFor(c);
    // A bare or a quoted revision; unbalanced quotes are not a match.
    const m = /^(?:"(\d+)"|(\d+))$/.exec(String(c.headers["if-match"] ?? ""));
    const ifMatch = m?.[1] ?? m?.[2];
    if (ifMatch === undefined || Number(ifMatch) !== t.revision) throw stale(t.revision);
    const { plan_id, monitors, prune } = parseApplyBody(c.body);
    const issued = await stores.plans.get(plan_id, now());
    // The body is not validated yet (plan_required comes first), so hash it defensively:
    // a list too deep to be a monitor set was never planned.
    const keyOf = (list: unknown[]): string | null => {
      try {
        return sha256(listKey(list));
      } catch (e) {
        if (e instanceof UnplannableList) return null;
        throw e;
      }
    };
    if (
      !issued ||
      issued.caller !== c.identity!.id ||
      issued.team !== t.slug ||
      issued.baseRevision !== t.revision ||
      issued.listKey !== keyOf(monitors)
    ) {
      throw new ApiError(
        "plan_required",
        "plan_id was not issued to this caller for exactly this team, revision and monitor list",
      );
    }
    const next = checkList(t, monitors);
    let shared = await sharedFunctionWrites(stores.teams, t, next);
    const { changes } = diff(t.monitors, next);
    const named = (action: "create" | "delete") => changes.filter((x) => x.action === action).map((x) => x.name);
    const names = named("delete");
    if (names.length && !prune) throw new ApiError("prune_required", `would delete ${names.join(", ")}`, { names });
    if (t.limit !== null && next.length > t.limit) {
      throw new ApiError("quota_exceeded", `${next.length} monitors exceeds the limit of ${t.limit}`, {
        limit: t.limit,
        after: next.length,
      });
    }
    if (!applyQueue) {
      // An internal error (500, code internal), not a client one: nothing the caller sends fixes
      // it. Refused before any write, and for a no-change apply too, which would otherwise
      // report success without queueing the trigger it exists to re-send.
      logger.error("apply refused: no apply queue is configured (LOOKOUT_APPLY_QUEUE_URL)", { team: t.slug });
      throw new Error("no apply queue is configured");
    }
    // A no-change apply writes nothing but still re-sends the compile trigger, so running apply
    // again recovers from a trigger that was lost after an earlier write.
    if (!changes.length) {
      await queueCompile(applyQueue, t.slug, t.revision, t.monitors, t.monitors);
      return { status: 200, body: monitorSet(t) };
    }
    let r = await stores.teams.applyMonitors(t.slug, t.revision, next, shared);
    // Another apply changed an index entry this one read: read the entries again and check again, so the later of
    // two conflicting applies is refused with the conflict instead of admitted alongside it.
    for (let attempt = 1; !r.ok && r.reason === "contended"; attempt++) {
      if (attempt >= APPLY_CONTENTION_ATTEMPTS) {
        throw new Error(`apply of ${t.slug}: shared function declarations kept changing under concurrent applies`);
      }
      await new Promise((done) => setTimeout(done, Math.random() * 20 * attempt));
      shared = await sharedFunctionWrites(stores.teams, t, next);
      r = await stores.teams.applyMonitors(t.slug, t.revision, next, shared);
    }
    if (!r.ok && r.reason === "unindexed") throw unindexed();
    if (r.ok) {
      const forgotten = forgetLastAlerts(t.slug, [...named("delete"), ...named("create")]);
      try {
        await queueCompile(applyQueue, t.slug, r.team.revision, t.monitors, r.team.monitors);
      } finally {
        await forgotten;
      }
      return { status: 200, body: monitorSet(r.team) };
    }
    if (r.reason === "stale") throw stale(r.current);
    if (r.reason === "quota") {
      // The limit was lowered between the check above and the write.
      throw new ApiError("quota_exceeded", `${r.count} monitors exceeds the limit of ${r.limit}`, {
        limit: r.limit,
        after: r.count,
      });
    }
    if (r.reason === "missing_channel") {
      checkList(r.team, monitors); // throws validation_failed naming the channel
      throw new ApiError("validation_failed", "a channel the monitors name no longer exists");
    }
    throw new ApiError("validation_failed", "the monitor set is too large to store; remove some monitors");
  });

  route("GET", "/v1/teams/{team}/status", true, async (c) => {
    const t = await teamFor(c);
    const summary = await stores.alerts.summary(
      t.slug,
      t.monitors.map((m) => m.name),
      now(),
    );
    // What the compiler left out of each network's snapshot, while the team is still at the revision it read.
    // A network with no record for the current revision has not compiled it yet: its monitors read as pending.
    // The record names every left-out monitor even when its capped errors no longer give the reason.
    const leftOut = new Map<string | null, string[]>();
    const compiledFor = new Map<string, { version: string; compiledAt: string | null }>();
    for (const network of deps.networks) {
      const compiled = await stores.compileStatus.get(t.slug, network);
      if (compiled?.revision !== t.revision) continue;
      compiledFor.set(network, { version: compiled.version, compiledAt: compiled.compiledAt ?? null });
      for (const e of compiled.errors) leftOut.set(e.monitor, [...(leftOut.get(e.monitor) ?? []), e.reason]);
      for (const name of compiled.omitted ?? []) if (!leftOut.has(name)) leftOut.set(name, [LEFT_OUT]);
      if (compiled.teamWide && !leftOut.has(null)) leftOut.set(null, [LEFT_OUT]);
    }
    // What the engine itself reports, from the status file the relay copies. Network health is shared;
    // monitor states are looked up by this team's own engine names only. The compiler's verdict comes first: a
    // monitor it left out never reaches the engine, so the engine has nothing to add about it.
    const engine = engineHealth(
      new Map(await Promise.all(deps.networks.map(async (n) => [n, await stores.engineStatus.get(n)] as const))),
      now(),
      engineStaleSeconds,
    );
    return {
      status: 200,
      body: {
        revision: t.revision,
        engine: engine.view,
        monitors: t.monitors.map((m) => {
          const s = summary.get(m.name);
          const why = [...(leftOut.get(null) ?? []), ...(leftOut.get(m.name) ?? [])];
          if (m.enabled && !why.length) {
            const problem = engineMonitorProblem(t.slug, m, engine.live);
            if (problem) why.push(problem);
          }
          const notRunning = m.enabled && why.length > 0;
          // Not running wins; otherwise a monitor is active only once its revision compiled and, when the engine's
          // status is fresh, the engine has loaded that version. A stale engine status falls back to the record.
          const compiled = compiledFor.get(m.network);
          const pending =
            m.enabled && !notRunning
              ? !compiled
                ? `revision ${t.revision} is not compiled yet`
                : engineBehind(m.network, compiled.version, engine.live)
                  ? "compiled, waiting for the engine to load it"
                  : null
              : null;
          return {
            name: m.name,
            enabled: m.enabled,
            state: !m.enabled ? "paused" : notRunning ? "not_running" : pending ? "pending" : "active",
            ...(notRunning ? { reason: why.join("; ") } : pending ? { reason: pending } : {}),
            compiled_at: compiled?.compiledAt ?? null,
            last_alert_at: s?.lastAlertAt ?? null,
            alerts_24h: s?.alerts24h ?? 0,
          };
        }),
      },
    };
  });

  route("GET", "/v1/teams/{team}/alerts", true, async (c) => {
    const t = await teamFor(c);
    const monitor = c.query.get("monitor");
    const since = c.query.get("since");
    let cutoff: number | undefined;
    if (since !== null) {
      const m = /^(\d+)([hd])$/.exec(since);
      if (!m) throw new ApiError("validation_failed", "since must be a duration like 24h or 7d");
      cutoff = now() - Number(m[1]) * (m[2] === "h" ? 3600_000 : DAY);
    }
    const alerts = await stores.alerts.list(t.slug, {
      monitor: monitor ?? undefined,
      since: cutoff,
      now: now(),
      limit: MAX_ALERTS,
    });
    return { status: 200, body: { alerts } };
  });

  // Feedback, bug reports and feature requests. Any member may send them, team tokens included, so an agent
  // can report what it hit. Stored first; the notification is best effort, and a failed one is logged for the alarm.
  route("POST", "/v1/teams/{team}/feedback", true, async (c) => {
    const t = await teamFor(c, false);
    const body = parseFeedbackBody(c.body);
    const record: FeedbackRecord = {
      id: newFeedbackId(),
      team: t.slug,
      ...body,
      submittedBy: c.identity!.id,
      email: c.identity!.email,
      createdAt: now(),
    };
    // The log line names the submission, never its text.
    const fields = { team: t.slug, feedback_id: record.id, type: record.type };
    // An unclaimed team's submissions are stored and logged, never emailed.
    const unclaimed = isUnclaimed(t);
    let email = !unclaimed;
    let note: string | undefined;
    // An unclaimed team's gaps take the bounded path with a TTL, so an anonymous team cannot store records without
    // limit; everyone else's are kept.
    if (record.type === "gap" && !unclaimed) {
      // A gap is never refused for volume and is always stored; only the email is bounded, per team and UTC day.
      const n = await stores.feedback.submitGap(record);
      if (typeof n !== "number") {
        // The count failed after the gap was stored: email it anyway, since the record is what matters.
        warn(logger, "feature gap day count failed", { ...fields, ...notifyFailure(n.failed) });
      } else if (n > MAX_GAP_EMAILS_PER_DAY) {
        logger.info("feature gap stored; daily email bound reached", fields);
        email = false;
      } else if (n === MAX_GAP_EMAILS_PER_DAY) {
        note = lastGapEmailNote(t.slug);
      }
    } else if ((await stores.feedback.submit(record, MAX_FEEDBACK_PER_DAY)) === "limit") {
      throw new ApiError(
        "quota_exceeded",
        `a team can send at most ${MAX_FEEDBACK_PER_DAY} feedback, bug and feature submissions per UTC day; try again tomorrow`,
        { limit: MAX_FEEDBACK_PER_DAY },
      );
    }
    if (!email) {
      // Past the team's daily email bound, or an unclaimed team: stored only.
      if (unclaimed) logger.info("feedback stored; unclaimed teams are not emailed", fields);
    } else if (!deps.feedbackNotifier) {
      logger.info("feedback stored; no feedback topic is configured (LOOKOUT_FEEDBACK_TOPIC_ARN)", fields);
    } else {
      try {
        await deps.feedbackNotifier.notify(record, note);
        logger.info("feedback stored and sent", fields);
      } catch (e) {
        logger.error("feedback notification failed", { ...fields, ...notifyFailure(e) });
      }
    }
    return {
      status: 201,
      body: { id: record.id, type: record.type, created_at: new Date(record.createdAt).toISOString() },
    };
  });

  // Stripe's webhook: authenticated by its signature, not a bearer token, over the exact bytes received.
  route(
    "POST",
    "/webhooks/stripe",
    false,
    async (c) => {
      if (c.raw && c.raw.length > MAX_BODY_BYTES) return { status: 400 };
      if (!deps.stripeWebhook) {
        logger.error("stripe webhook received but Stripe is not configured", {});
        return { status: 500, body: { error: { code: "internal", message: "the event could not be applied yet" } } };
      }
      const r = await deps.stripeWebhook(c.raw ?? Buffer.alloc(0), c.headers["stripe-signature"]);
      // 400 carries no detail, so a caller learns nothing about why its signature failed.
      if (r.status !== 500) return { status: r.status };
      return { status: 500, body: { error: { code: "internal", message: "the event could not be applied yet" } } };
    },
    { raw: true },
  );

  const json = (status: number, body: unknown, headers: Record<string, string> = {}): ApiResponse =>
    body === undefined
      ? { status, headers }
      : { status, headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) };

  return async (req: ApiRequest): Promise<ApiResponse> => {
    const started = now();
    const method = req.method.toUpperCase();
    let template = "(unmatched)";
    const resolved: Ctx["resolved"] = {};
    let principal: Principal | undefined;
    // The request line is the per-team usage record the daily rollup reads: labels and counts
    // only, never a body, a query string, an id or an email.
    const finish = (res: ApiResponse) => {
      const usage = usageLabels(req.headers, inProcess);
      const team = principal !== undefined ? resolved.team : undefined;
      const methodLabel = METHODS.has(method) ? method : "OTHER";
      logger.info("request", {
        method: methodLabel,
        route: template,
        status: res.status,
        ms: now() - started,
        ...(team !== undefined ? { team } : {}),
        ...(principal !== undefined ? { principal } : {}),
        ...usage,
        ...(req.requestId !== undefined ? { requestId: req.requestId } : {}),
      });
      gauge(
        "ApiRequests",
        {
          Route: `${methodLabel} ${template}`,
          Client: usage.client,
          StatusClass: statusClass(res.status),
        },
        1,
        "Count",
      );
      gauge("ClientCommands", { Client: usage.client, Command: usage.command, Skill: usage.skill }, 1, "Count");
      return res;
    };
    try {
      const match = routes.map((r) => ({ r, m: r.method === method ? r.re.exec(req.path) : null })).find((x) => x.m);
      if (!match) {
        const otherMethodExists = routes.some((r) => r.re.test(req.path));
        const headers = noRouteHeaders(req, otherMethodExists);
        return finish(json(404, { error: { code: "not_found", message: `no route ${method} ${req.path}` } }, headers));
      }
      const { r, m } = match;
      template = r.template;
      let reply: Reply;
      try {
        let params: string[];
        try {
          params = m!.slice(1).map((p) => decodeURIComponent(p));
        } catch {
          throw new ApiError("not_found", "malformed path");
        }
        let identity: Identity | null = null;
        if (r.auth) {
          const tok = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
          identity = tok ? await verifier.verify(tok) : null;
          if (!identity) throw new ApiError("unauthorized", "missing or invalid bearer token");
          if (inProcess) {
            principal = "mcp";
          } else if (isTokenIdentity(identity.id)) {
            principal = "team-token";
          } else {
            principal = "user";
          }
        }
        let body: unknown;
        let raw: Buffer | undefined;
        if (r.raw) {
          raw = req.rawBody ?? (req.body === undefined ? undefined : Buffer.from(req.body, "utf8"));
        } else if (
          req.body &&
          (r.method === "POST" || r.method === "PUT" || r.method === "PATCH" || r.method === "DELETE")
        ) {
          if (Buffer.byteLength(req.body, "utf8") > MAX_BODY_BYTES) {
            throw new ApiError("validation_failed", `body exceeds ${MAX_BODY_BYTES} bytes`);
          }
          try {
            body = JSON.parse(req.body);
          } catch {
            throw new ApiError("validation_failed", "body is not valid JSON");
          }
        }
        reply = await r.handler({
          params,
          body,
          raw,
          identity,
          method: r.method,
          query: req.query,
          headers: req.headers,
          resolved,
          sourceIp: req.sourceIp,
        });
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        reply = { status: e.opts.status ?? STATUS[e.code], body: errorBody(e), headers: e.opts.headers };
      }
      try {
        assertMatchesContract(method, r.template, reply.status, reply.body);
      } catch (e) {
        logger.error("response failed the contract check", { method, route: r.template, detail: (e as Error).message });
        return finish(json(500, { error: { code: "internal", message: "response failed the contract check" } }));
      }
      return finish(json(reply.status, reply.body, reply.headers));
    } catch (e) {
      logger.error("unhandled error", { method, route: template, detail: (e as Error)?.stack ?? String(e) });
      return finish(json(500, { error: { code: "internal", message: "internal error" } }));
    }
  };
}

/** The app for one person whose identity the caller has already verified. */
export type AppAs = (identity: Identity) => (req: ApiRequest) => Promise<ApiResponse>;
export const appAs =
  (deps: AppDeps): AppAs =>
  (identity) => {
    const app = createApp({ ...deps, verifier: { verify: async () => identity }, inProcess: true });
    // The app asks its verifier only when a bearer is present; this one accepts any value.
    return (req) => app({ ...req, headers: { ...req.headers, authorization: "Bearer in-process" } });
  };
