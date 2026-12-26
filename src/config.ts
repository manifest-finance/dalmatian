// Configuration from the environment, and assembly of the app from it.
import { MemoryApplyQueue, SqsApplyQueue, type ApplyQueue } from "./apply-queue.js";
import { appAs, createApp, type ApiRequest, type ApiResponse, type AppDeps, type OAuthMetadata } from "./app.js";
import { JwtVerifier, type JwtVerifierOptions } from "./auth/jwt.js";
import { WorkosHttpDirectory, type IdentityDirectory } from "./auth/workos-users.js";
import { StaticTokenVerifier, type StaticToken } from "./auth/static.js";
import { TeamTokenVerifier } from "./auth/team-token.js";
import { ChainVerifier, type TokenVerifier } from "./auth/verifier.js";
import { UnsupportedBacktester } from "./backtest.js";
import { withBillingReturnPage } from "./billing/return-page.js";
import { keyOfMode, StripeHttpClient, stripeModeFrom, type StripeMode } from "./billing/stripe.js";
import { REQUEST_BUDGET_MS } from "./billing/upgrade.js";
import { createStripeWebhook, type StripeWebhook } from "./billing/webhook.js";
import { DEFAULT_NETWORKS } from "./domain/schema.js";
import { DEFAULT_ENGINE_STALE_SECONDS } from "./engine/health.js";
import { SnsFeedbackNotifier } from "./feedback/notify.js";
import type { Handler } from "./http.js";
import { jsonLogger } from "./log.js";
import { createFront, type McpConfig } from "./mcp/front.js";
import { withPublicReads } from "./public.js";
import { LocalKeyCipher, type SecretCipher } from "./secrets/cipher.js";
import { KmsCipher } from "./secrets/kms.js";
import { lazy, ssmParameterReader, type ParameterReader } from "./secrets/parameter.js";
import { DynamoStores, documentClient, type DynamoTables } from "./store/dynamo.js";
import { MemoryStores } from "./store/memory.js";
import type { Stores } from "./store/types.js";
import { gaugeFromEnv } from "./metrics.js";

export interface Config {
  store: { kind: "memory" } | { kind: "dynamodb"; tables: DynamoTables; endpoint?: string; region?: string };
  staticToken?: StaticToken;
  jwt?: Omit<JwtVerifierOptions, "keys">;
  oauth: OAuthMetadata;
  /** Base64 of a 32-byte key for LocalKeyCipher, the stand-in for KMS. */
  secretKey: string;
  networks: string[];
  planTtlMs: number;
  /** LOOKOUT_MAX_UNCLAIMED_TEAMS: the total cap on unclaimed teams; unset or 0 turns POST /v1/signup off. */
  maxUnclaimedTeams?: number;
  /** LOOKOUT_SIGNUPS_PER_ADDRESS: sign-ups one source address may make per window; unset uses the app's default. */
  signupsPerAddress?: number;
  /** LOOKOUT_SIGNUP_WINDOW_SECONDS, in ms: the fixed per-address window; unset uses the app's default (a UTC day). */
  signupWindowMs?: number;
  /** LOOKOUT_ENGINE_STALE_SECONDS: how old the relayed engine status may be (engine/health.ts). */
  engineStaleSeconds: number;
  /**
   * The channel-secrets KMS key (LOOKOUT_KMS_KEY_ID). When set, new channel secrets are
   * encrypted under it, which the router can decrypt; without it LocalKeyCipher is used.
   */
  kmsKeyId?: string;
  /** The rule compiler's SQS FIFO queue (LOOKOUT_APPLY_QUEUE_URL); see applyQueueFor. */
  applyQueueUrl?: string;
  /** Stripe; absent when no webhook secret is configured. See stripeConfig. */
  stripe?: StripeConfig;
  /**
   * LOOKOUT_BILLING_RETURN_URL: the https page Checkout and the Billing Portal send a person back to. The upgrade
   * routes need it and a Stripe API key; without both they cannot reach Stripe (billingFor).
   */
  billingReturnUrl?: string;
  /**
   * LOOKOUT_CHECKOUT_PAUSED=true: POST /upgrade refuses every new checkout with the same 503 as a deployment without
   * billing, while the billing portal, GET /upgrade and the webhook keep working, so an existing subscriber can still
   * cancel. Unset or "false": checkout runs as configured.
   */
  checkoutPaused?: boolean;
  /** The MCP endpoint; absent without LOOKOUT_MCP_AUTHKIT_DOMAIN, and its paths then answer 404. */
  mcp?: McpConfig;
  /** LOOKOUT_FEEDBACK_TOPIC_ARN: the SNS topic POST /feedback publishes each submission to. */
  feedbackTopicArn?: string;
  /**
   * The WorkOS API key DELETE /v1/me deletes the sign-in identity with: LOOKOUT_WORKOS_API_KEY, or the
   * name of its SSM SecureString in LOOKOUT_WORKOS_API_KEY_PARAMETER, read for each deletion. Without one, DELETE /v1/me
   * answers 503 before writing anything.
   */
  workosApiKey?: { value: string } | { parameter: string };
  /** LOOKOUT_WORKOS_API_URL; WorkOS itself when absent. */
  workosApiUrl?: string;
}

/**
 * Each secret is given directly (local runs, `stripe listen`) or as the name of an SSM SecureString the Lambda reads
 * on first use (infra/lambda.tf). Reading lazily keeps an environment whose Stripe parameters do not exist yet
 * serving every other route.
 */
export interface StripeConfig {
  webhookSecret: { value: string } | { parameter: string };
  apiKey: { value: string } | { parameter: string } | null;
  /** LOOKOUT_STRIPE_API_URL, for a local stand-in; Stripe itself by default. */
  apiUrl?: string;
  /**
   * LOOKOUT_STRIPE_MODE: when set, the API key must be of this mode and the webhook refuses events of the other one.
   * infra/ always sets it, so a mode change deploys new containers that read both parameters afresh.
   */
  mode: StripeMode | null;
}

export function stripeConfig(env: Record<string, string | undefined>): StripeConfig | undefined {
  const source = (value: string | undefined, parameter: string | undefined) =>
    value ? { value } : parameter ? { parameter } : null;
  const webhookSecret = source(env.LOOKOUT_STRIPE_WEBHOOK_SECRET, env.LOOKOUT_STRIPE_WEBHOOK_SECRET_PARAMETER);
  if (!webhookSecret) return undefined;
  const apiUrl = env.LOOKOUT_STRIPE_API_URL;
  if (apiUrl && !/^https?:\/\//.test(apiUrl)) throw new Error("LOOKOUT_STRIPE_API_URL must be an http(s) URL");
  return {
    webhookSecret,
    apiKey: source(env.LOOKOUT_STRIPE_API_KEY, env.LOOKOUT_STRIPE_API_KEY_PARAMETER),
    ...(apiUrl ? { apiUrl } : {}),
    mode: stripeModeFrom(env.LOOKOUT_STRIPE_MODE),
  };
}

export const MIN_STATIC_TOKEN_LENGTH = 32;

const list = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

export interface LoadOptions {
  /**
   * Accept a plain-http loopback LOOKOUT_OAUTH_ISSUER. Only the local entry
   * points (npm start, check:workos) pass it; the Lambda requires https.
   */
  allowLoopbackIssuer?: boolean;
}

export function loadConfig(env: Record<string, string | undefined>, opts: LoadOptions = {}): Config {
  const missing: string[] = [];
  const need = (k: string) => {
    const v = env[k];
    if (!v) missing.push(k);
    return v ?? "";
  };

  const kind = env.LOOKOUT_STORE ?? "dynamodb";
  if (kind !== "memory" && kind !== "dynamodb")
    throw new Error(`LOOKOUT_STORE must be memory or dynamodb, not ${kind}`);
  const store: Config["store"] =
    kind === "memory"
      ? { kind }
      : {
          kind,
          tables: {
            teams: need("LOOKOUT_TEAMS_TABLE"),
            plans: need("LOOKOUT_PLANS_TABLE"),
            alerts: need("LOOKOUT_ALERTS_TABLE"),
          },
          endpoint: env.DYNAMODB_ENDPOINT || undefined,
          region: env.AWS_REGION || undefined,
        };

  let staticToken: StaticToken | undefined;
  if (env.LOOKOUT_TOKEN) {
    if (env.LOOKOUT_TOKEN.length < MIN_STATIC_TOKEN_LENGTH) {
      throw new Error(`LOOKOUT_TOKEN must be at least ${MIN_STATIC_TOKEN_LENGTH} characters`);
    }
    staticToken = {
      token: env.LOOKOUT_TOKEN,
      user: { id: need("LOOKOUT_TOKEN_USER_ID"), email: need("LOOKOUT_TOKEN_EMAIL") },
      principals: list(env.LOOKOUT_TOKEN_PRINCIPALS),
    };
  }

  // LOOKOUT_WORKOS_CLIENT_ID derives the verifier and the discovery document from
  // the WorkOS User Management endpoints; any explicit variable below overrides
  // the derived value.
  const workos = workosDefaults(env);

  let jwt: Config["jwt"];
  if (workos || env.LOOKOUT_JWT_ISSUER || env.LOOKOUT_JWKS_URL) {
    jwt = {
      issuer: env.LOOKOUT_JWT_ISSUER || workos?.issuer || need("LOOKOUT_JWT_ISSUER"),
      jwksUrl: env.LOOKOUT_JWKS_URL || workos?.jwksUrl || need("LOOKOUT_JWKS_URL"),
      audience: env.LOOKOUT_JWT_AUDIENCE || undefined,
      clientId: env.LOOKOUT_JWT_CLIENT_ID || workos?.clientId || undefined,
      orgClaim: env.LOOKOUT_JWT_ORG_CLAIM || undefined,
      emailClaim: env.LOOKOUT_JWT_EMAIL_CLAIM || undefined,
    };
  }
  if (jwt && !jwt.audience && !jwt.clientId) missing.push("LOOKOUT_JWT_AUDIENCE or LOOKOUT_JWT_CLIENT_ID");
  if (!staticToken && !jwt) missing.push("LOOKOUT_TOKEN, LOOKOUT_WORKOS_CLIENT_ID or LOOKOUT_JWT_ISSUER");

  // The discovery document is this API's metadata, so its issuer is this API's
  // canonical URL (RFC 8414, section 3.3): configured, never the identity
  // provider's and never taken from a request's Host header.
  const issuer = need("LOOKOUT_OAUTH_ISSUER");
  if (issuer && !issuerOk(issuer, opts.allowLoopbackIssuer ?? false)) {
    throw new Error("LOOKOUT_OAUTH_ISSUER must be this API's https URL, with no query or fragment");
  }
  // The client id the discovery document names, so a public client (the CLI) can run the device flow without its
  // own setting. WorkOS device-flow requests carry the environment's client id.
  const oauthClientId = env.LOOKOUT_OAUTH_CLIENT_ID || workos?.clientId;
  if (oauthClientId && !/^[\x21-\x7e]+$/.test(oauthClientId)) {
    throw new Error("LOOKOUT_OAUTH_CLIENT_ID must be printable ASCII with no whitespace");
  }
  const oauth: OAuthMetadata = {
    issuer,
    device_authorization_endpoint:
      env.LOOKOUT_OAUTH_DEVICE_AUTHORIZATION_ENDPOINT ||
      workos?.deviceAuthorizationEndpoint ||
      need("LOOKOUT_OAUTH_DEVICE_AUTHORIZATION_ENDPOINT"),
    token_endpoint: env.LOOKOUT_OAUTH_TOKEN_ENDPOINT || workos?.tokenEndpoint || need("LOOKOUT_OAUTH_TOKEN_ENDPOINT"),
    ...(oauthClientId ? { client_id: oauthClientId } : {}),
  };
  const billingReturnUrl = env.LOOKOUT_BILLING_RETURN_URL;
  if (billingReturnUrl && !issuerOk(billingReturnUrl, opts.allowLoopbackIssuer ?? false)) {
    throw new Error("LOOKOUT_BILLING_RETURN_URL must be an https URL with no query or fragment");
  }
  const checkoutPaused = env.LOOKOUT_CHECKOUT_PAUSED || "false";
  if (checkoutPaused !== "true" && checkoutPaused !== "false") {
    throw new Error('LOOKOUT_CHECKOUT_PAUSED must be "true" or "false"');
  }
  const authkitDomain = env.LOOKOUT_MCP_AUTHKIT_DOMAIN;
  if (authkitDomain && !/^https:\/\/[^/?#\s]+$/.test(authkitDomain)) {
    throw new Error("LOOKOUT_MCP_AUTHKIT_DOMAIN must be an https origin, with no path");
  }
  if (authkitDomain && !workos) missing.push("LOOKOUT_WORKOS_CLIENT_ID (LOOKOUT_MCP_AUTHKIT_DOMAIN needs it)");
  const feedbackTopicArn = env.LOOKOUT_FEEDBACK_TOPIC_ARN;
  if (feedbackTopicArn && !/^arn:aws[a-z-]*:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]{1,256}$/.test(feedbackTopicArn)) {
    throw new Error("LOOKOUT_FEEDBACK_TOPIC_ARN must be an SNS topic ARN");
  }
  const workosApiKey = env.LOOKOUT_WORKOS_API_KEY
    ? { value: env.LOOKOUT_WORKOS_API_KEY }
    : env.LOOKOUT_WORKOS_API_KEY_PARAMETER
      ? { parameter: env.LOOKOUT_WORKOS_API_KEY_PARAMETER }
      : undefined;
  const secretKey = need("LOOKOUT_SECRET_KEY");
  if (missing.length) throw new Error(`missing configuration: ${missing.join(", ")}`);
  if (Buffer.from(secretKey, "base64").length !== 32) throw new Error("LOOKOUT_SECRET_KEY must be base64 of 32 bytes");

  const ttl = Number(env.LOOKOUT_PLAN_TTL_SECONDS ?? 3600);
  if (!Number.isInteger(ttl) || ttl <= 0) throw new Error("LOOKOUT_PLAN_TTL_SECONDS must be a positive integer");
  const networks = list(env.LOOKOUT_NETWORKS);
  const stripe = stripeConfig(env);
  const stale = Number(env.LOOKOUT_ENGINE_STALE_SECONDS || DEFAULT_ENGINE_STALE_SECONDS);
  if (!Number.isInteger(stale) || stale <= 0)
    throw new Error("LOOKOUT_ENGINE_STALE_SECONDS must be a positive integer");

  const maxUnclaimed = env.LOOKOUT_MAX_UNCLAIMED_TEAMS || undefined;
  if (maxUnclaimed !== undefined && !/^\d+$/.test(maxUnclaimed)) {
    throw new Error("LOOKOUT_MAX_UNCLAIMED_TEAMS must be a non-negative integer");
  }
  // Empty means unset, as for LOOKOUT_MAX_UNCLAIMED_TEAMS. Sign-up is turned off with the cap, never with these.
  const perAddress = env.LOOKOUT_SIGNUPS_PER_ADDRESS || undefined;
  if (perAddress !== undefined && !/^[1-9]\d*$/.test(perAddress)) {
    throw new Error("LOOKOUT_SIGNUPS_PER_ADDRESS must be a positive integer");
  }
  const windowSeconds = env.LOOKOUT_SIGNUP_WINDOW_SECONDS || undefined;
  if (windowSeconds !== undefined && !/^[1-9]\d*$/.test(windowSeconds)) {
    throw new Error("LOOKOUT_SIGNUP_WINDOW_SECONDS must be a positive integer");
  }

  return {
    store,
    staticToken,
    jwt,
    oauth,
    secretKey,
    networks: networks.length ? networks : DEFAULT_NETWORKS,
    planTtlMs: ttl * 1000,
    engineStaleSeconds: stale,
    ...(maxUnclaimed !== undefined ? { maxUnclaimedTeams: Number(maxUnclaimed) } : {}),
    ...(perAddress !== undefined ? { signupsPerAddress: Number(perAddress) } : {}),
    ...(windowSeconds !== undefined ? { signupWindowMs: Number(windowSeconds) * 1000 } : {}),
    ...(env.LOOKOUT_KMS_KEY_ID ? { kmsKeyId: env.LOOKOUT_KMS_KEY_ID } : {}),
    ...(env.LOOKOUT_APPLY_QUEUE_URL ? { applyQueueUrl: env.LOOKOUT_APPLY_QUEUE_URL } : {}),
    ...(stripe ? { stripe } : {}),
    ...(billingReturnUrl ? { billingReturnUrl } : {}),
    ...(checkoutPaused === "true" ? { checkoutPaused: true } : {}),
    ...(feedbackTopicArn ? { feedbackTopicArn } : {}),
    ...(workosApiKey ? { workosApiKey } : {}),
    ...(env.LOOKOUT_WORKOS_API_URL ? { workosApiUrl: env.LOOKOUT_WORKOS_API_URL.replace(/\/+$/, "") } : {}),
    ...(authkitDomain && workos
      ? {
          mcp: {
            publicUrl: issuer.replace(/\/+$/, ""),
            authkitDomain,
            workosClientId: workos.clientId,
            workosApiUrl: workos.api,
          },
        }
      : {}),
  };
}

function issuerOk(u: string, allowLoopback: boolean): boolean {
  try {
    const x = new URL(u);
    const loopback = allowLoopback && ["127.0.0.1", "localhost", "[::1]"].includes(x.hostname);
    return (
      (x.protocol === "https:" || (x.protocol === "http:" && loopback)) && !x.search && !x.hash && !u.includes("#")
    );
  } catch {
    return false;
  }
}

export const WORKOS_API_URL = "https://api.workos.com";

/**
 * Endpoints for a WorkOS client. Access tokens from the User Management device
 * flow carry `iss` = <api>/user_management/<client_id>, `client_id` and no `aud`;
 * their keys are at <api>/sso/jwks/<client_id>. The AuthKit domain's /oauth2/* endpoints serve OAuth
 * applications, and refuse an environment client id as invalid_client.
 */
export function workosDefaults(env: Record<string, string | undefined>) {
  const clientId = env.LOOKOUT_WORKOS_CLIENT_ID;
  if (!clientId) return undefined;
  if (!/^client_[0-9A-Za-z]+$/.test(clientId)) throw new Error("LOOKOUT_WORKOS_CLIENT_ID must look like client_<id>");
  const api = (env.LOOKOUT_WORKOS_API_URL || WORKOS_API_URL).replace(/\/+$/, "");
  return {
    api,
    clientId,
    issuer: `${api}/user_management/${clientId}`,
    jwksUrl: `${api}/sso/jwks/${clientId}`,
    deviceAuthorizationEndpoint: `${api}/user_management/authorize/device`,
    tokenEndpoint: `${api}/user_management/authenticate`,
  };
}

export function buildStores(config: Config): Stores {
  if (config.store.kind === "memory") return new MemoryStores();
  const db = documentClient({
    ...(config.store.endpoint ? { endpoint: config.store.endpoint } : {}),
    ...(config.store.region ? { region: config.store.region } : {}),
  });
  return new DynamoStores(db, config.store.tables);
}

export function buildVerifier(config: Config, stores: Stores): TokenVerifier {
  // Team tokens are always accepted: they live in the store, not in configuration.
  const verifiers: TokenVerifier[] = [new TeamTokenVerifier(stores.tokens)];
  if (config.staticToken) verifiers.push(new StaticTokenVerifier([config.staticToken]));
  if (config.jwt) verifiers.push(new JwtVerifier(config.jwt));
  return new ChainVerifier(verifiers);
}

/**
 * MCP access tokens only: AuthKit issues them to a client such as Claude, with the MCP URL as their audience. The
 * CLI's tokens come from another issuer, so neither kind works on the other's paths.
 */
export const mcpVerifier = (mcp: McpConfig, keys?: JwtVerifierOptions["keys"]): TokenVerifier =>
  new JwtVerifier({
    issuer: mcp.authkitDomain,
    jwksUrl: `${mcp.authkitDomain}/oauth2/jwks`,
    audience: `${mcp.publicUrl}/mcp`,
    refuseAgents: true,
    keys,
  });

/**
 * The configured queue. Without one, an in-memory store (local runs) gets a queue nothing
 * consumes, and a DynamoDB store gets none, so apply refuses rather than store a change that
 * never compiles. Missing configuration does not stop the API starting: every other route
 * still works.
 */
/** KMS when a key is configured, so the router (which holds no local key) can decrypt. */
export function cipherFor(config: Config): SecretCipher {
  return config.kmsKeyId ? new KmsCipher(config.kmsKeyId) : LocalKeyCipher.fromBase64(config.secretKey);
}

export function applyQueueFor(config: Config): ApplyQueue | null {
  if (config.applyQueueUrl) return new SqsApplyQueue(config.applyQueueUrl);
  return config.store.kind === "memory" ? new MemoryApplyQueue() : null;
}

/**
 * Stripe for the upgrade routes: null unless the configuration has a Stripe API key and a return URL. The key from
 * SSM is read on the first upgrade or portal request, not at cold start. `checkoutPaused` stops only new checkouts.
 */
export function billingFor(config: Config, read: ParameterReader = ssmParameterReader()) {
  const key = config.stripe?.apiKey;
  if (!key || !config.billingReturnUrl) return null;
  const mode = config.stripe?.mode ?? null;
  const apiKey = lazy(keyOfMode(mode, "value" in key ? async () => key.value : () => read(key.parameter)));
  const stripe = new StripeHttpClient({ apiKey, ...(config.stripe?.apiUrl ? { baseUrl: config.stripe.apiUrl } : {}) });
  return { stripe, returnUrl: config.billingReturnUrl, checkoutPaused: config.checkoutPaused ?? false };
}

/**
 * WorkOS for DELETE /v1/me, or null when no WorkOS API key is configured. The key is read for each call and never kept:
 * deletions are rare, and a replaced key then needs no new containers.
 */
export function directoryFor(config: Config, read: ParameterReader = ssmParameterReader()): IdentityDirectory | null {
  const key = config.workosApiKey;
  if (!key) return null;
  const apiKey = "value" in key ? async () => key.value : () => read(key.parameter);
  return new WorkosHttpDirectory({ apiKey, baseUrl: config.workosApiUrl ?? WORKOS_API_URL });
}

/** The Stripe webhook for the configuration, or null when it names no webhook secret. */
export function stripeWebhookFor(
  config: Config,
  stores: Stores,
  read: ParameterReader = ssmParameterReader(),
): StripeWebhook | null {
  const s = config.stripe;
  if (!s) return null;
  const resolve = (src: { value: string } | { parameter: string }) =>
    "value" in src ? async () => src.value : lazy(() => read(src.parameter));
  const key = s.apiKey;
  const apiKey = key
    ? lazy(keyOfMode(s.mode, "value" in key ? async () => key.value : () => read(key.parameter)))
    : async (): Promise<string> => {
        throw new Error("no Stripe API key is configured (LOOKOUT_STRIPE_API_KEY or LOOKOUT_STRIPE_API_KEY_PARAMETER)");
      };
  const client = new StripeHttpClient({ apiKey, ...(s.apiUrl ? { baseUrl: s.apiUrl } : {}) });
  return createStripeWebhook({
    store: stores.billing,
    // Each delivery's Stripe calls share one budget, so the webhook answers (500 at worst) before the Lambda times out.
    stripe: async () => client.bounded(REQUEST_BUDGET_MS),
    secret: resolve(s.webhookSecret),
    mode: s.mode,
    logger: jsonLogger,
  });
}

export function buildApp(
  config: Config,
  stores: Stores = buildStores(config),
): (req: ApiRequest) => Promise<ApiResponse> {
  const deps: AppDeps = {
    stores,
    verifier: buildVerifier(config, stores),
    cipher: cipherFor(config),
    backtester: new UnsupportedBacktester(),
    oauth: config.oauth,
    networks: config.networks,
    mcp: config.mcp !== undefined,
    planTtlMs: config.planTtlMs,
    engineStaleSeconds: config.engineStaleSeconds,
    maxUnclaimedTeams: config.maxUnclaimedTeams,
    signupsPerAddress: config.signupsPerAddress,
    signupWindowMs: config.signupWindowMs,
    applyQueue: applyQueueFor(config),
    billing: billingFor(config),
    stripeWebhook: stripeWebhookFor(config, stores),
    feedbackNotifier: config.feedbackTopicArn ? new SnsFeedbackNotifier(config.feedbackTopicArn) : null,
    directory: directoryFor(config),
    logger: jsonLogger,
    // Usage metrics; none unless the deployment names a namespace.
    gauge: gaugeFromEnv(process.env),
  };
  const app = createApp(deps);
  let handler: Handler = app;
  if (config.mcp) {
    handler = createFront({
      app,
      appAs: appAs(deps),
      stores,
      config: config.mcp,
      verifier: mcpVerifier(config.mcp),
      browserVerifier: new JwtVerifier(config.jwt!),
      logger: jsonLogger,
    });
  }
  return withPublicReads(withBillingReturnPage(handler, jsonLogger), config.mcp !== undefined, jsonLogger);
}
