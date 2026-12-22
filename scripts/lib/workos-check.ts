// The HTTP half of `npm run check:workos`: everything that talks to a Lookout API
// or the identity provider, so the same steps run against the in-process API and
// against a deployed one.
//
// Output discipline. A response can echo a credential in any field, so nothing a
// server sends is printed or put in an error as received. Diagnostics are fixed
// local messages, HTTP statuses, known OAuth error codes and counts. Remote user
// ids, team slugs and team token ids are compared or used in requests, never
// printed: each probe token is named locally (workos-check-<random>), and that name
// is what a cleanup failure reports for revoking by hand. The sign-in step prints
// the verification URL from the environment file, not the provider's, and a user
// code only in the provider's short documented format that overlaps no credential
// this run holds. Transport and parse failures are reported without their causes,
// which can carry response excerpts.
//
// Destination discipline. No request follows a redirect: discovery and every
// credential-bearing call refuse a 3xx. The discovery document's issuer must be
// the API URL, and its OAuth endpoints must equal the ones the environment file
// names, before any device code or refresh token is sent to them.
import { randomBytes } from "node:crypto";
import { workosDefaults } from "../../src/config.js";

export type Log = (msg: string, extra?: object) => void;

/** A failure whose message is fixed text and checked values only; safe to print. */
export class CheckError extends Error {}

const LOOPBACK = ["127.0.0.1", "localhost", "[::1]"];
const TOKEN_ID = /^[0-9a-f]{32}$/;
const TOKEN_VALUE = /^lkt_([0-9a-f]{32})_[A-Za-z0-9_-]{43}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** WorkOS user codes: two groups of four upper-case letters or digits, e.g. "BCDF-GHJK". */
const USER_CODE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
/** RFC 6749 section 5.2 and RFC 8628 section 3.5 error codes; anything else is reported as unrecognised. */
const OAUTH_ERRORS = new Set([
  "authorization_pending",
  "slow_down",
  "access_denied",
  "expired_token",
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
]);
/** The production handler's refusal when a team token calls a token route (src/app.ts, personFor). */
export const TEAM_TOKEN_REFUSAL = "team tokens cannot issue, list or revoke team tokens; sign in as a person";

const oauthCode = (body: any): string =>
  typeof body?.error === "string" && OAUTH_ERRORS.has(body.error) ? body.error : "unrecognised error";
const checked = (v: unknown, re: RegExp): string => (typeof v === "string" && re.test(v) ? v : "<unrecognised>");

/**
 * True when `value` can be printed next to these credentials: it neither contains
 * one nor is contained in one. Short credentials (under 8 characters) are ignored,
 * since any short string is a substring of something.
 */
export function clearOf(value: string, secrets: (string | undefined)[]): boolean {
  return secrets.every((s) => !s || s.length < 8 || (!value.includes(s) && !s.includes(value)));
}

/** https, or plain http on a loopback address; no query (not even a bare "?"), fragment or credentials. Never echoes its input. */
function checkUrl(raw: string, what: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new CheckError(`${what} must be an absolute URL`);
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && LOOPBACK.includes(u.hostname))) {
    throw new CheckError(`${what} must be https (plain http only on a loopback address)`);
  }
  if (u.search || u.hash || raw.includes("?") || raw.includes("#"))
    throw new CheckError(`${what} must have no query or fragment`);
  if (u.username || u.password) throw new CheckError(`${what} must not carry credentials`);
  return u;
}

/** The base URL of a deployed API; a trailing slash is dropped. */
export function apiBase(raw: string): string {
  return checkUrl(raw, "--api").toString().replace(/\/+$/, "");
}

/** The client id an environment file names: an explicit JWT client id, or the WorkOS client. */
export function clientIdFromEnv(env: Record<string, string>): string {
  const id = env.LOOKOUT_JWT_CLIENT_ID || env.LOOKOUT_WORKOS_CLIENT_ID;
  if (!id) throw new CheckError("the environment file names no LOOKOUT_WORKOS_CLIENT_ID or LOOKOUT_JWT_CLIENT_ID");
  return id;
}

/**
 * The page a person opens to enter a device-flow user code, from the environment
 * file (LOOKOUT_CHECK_VERIFICATION_URI): https, no query, fragment or credentials.
 * It is printed instead of the provider's verification URL, which this run cannot
 * vouch for. Undefined when the file names none.
 */
export function verificationUriFromEnv(env: Record<string, string>): string | undefined {
  const raw = env.LOOKOUT_CHECK_VERIFICATION_URI;
  if (!raw) return undefined;
  const u = checkUrl(raw, "LOOKOUT_CHECK_VERIFICATION_URI");
  if (u.protocol !== "https:") throw new CheckError("LOOKOUT_CHECK_VERIFICATION_URI must be https");
  return u.toString();
}

export interface OAuthEndpoints {
  device_authorization_endpoint: string;
  token_endpoint: string;
}

/**
 * The identity provider endpoints the environment file selects, derived exactly as
 * src/config.ts derives them: explicit variables first, then the WorkOS defaults.
 */
export function expectedEndpoints(env: Record<string, string>): OAuthEndpoints {
  let workos: ReturnType<typeof workosDefaults>;
  try {
    workos = workosDefaults(env);
  } catch {
    throw new CheckError("the environment file's LOOKOUT_WORKOS_CLIENT_ID is malformed");
  }
  const device = env.LOOKOUT_OAUTH_DEVICE_AUTHORIZATION_ENDPOINT || workos?.deviceAuthorizationEndpoint;
  const token = env.LOOKOUT_OAUTH_TOKEN_ENDPOINT || workos?.tokenEndpoint;
  if (!device || !token) throw new CheckError("the environment file names no identity provider endpoints");
  checkUrl(device, "the device authorization endpoint");
  checkUrl(token, "the token endpoint");
  return { device_authorization_endpoint: device, token_endpoint: token };
}

interface Reply {
  status: number;
  body: any;
}

/** One request: redirects refused, transport and parse failures reported under `step` with no cause attached. */
async function send(step: string, url: string, init: RequestInit): Promise<Reply> {
  let r: Response;
  try {
    r = await fetch(url, { ...init, redirect: "manual" });
  } catch {
    throw new CheckError(`${step}: the request failed`);
  }
  if (r.type === "opaqueredirect" || (r.status >= 300 && r.status < 400)) {
    throw new CheckError(`${step}: refused a redirect (HTTP ${r.status})`);
  }
  let body: any;
  try {
    const text = await r.text();
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  return { status: r.status, body };
}

const api = (step: string, base: string, method: string, path: string, bearer: string, json?: unknown) =>
  send(step, base + path, {
    method,
    headers: {
      authorization: `Bearer ${bearer}`,
      ...(json !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: json !== undefined ? JSON.stringify(json) : undefined,
  });

const form = (step: string, endpoint: string, fields: Record<string, string>) =>
  send(step, endpoint, { method: "POST", body: new URLSearchParams(fields) });

function expectStatus(step: string, got: number, want: number) {
  if (got !== want) throw new CheckError(`${step}: expected HTTP ${want}, got ${got}`);
}

/**
 * Reads the API's discovery document, as the CLI does. The issuer must be exactly
 * the API URL (RFC 8414: the issuer is where the document is served), and the
 * endpoints must equal `expect`, so credentials only ever go to the provider the
 * environment file selects. Returns `expect`, never the document's own strings.
 */
export async function readDiscovery(base: string, expect: OAuthEndpoints): Promise<OAuthEndpoints> {
  const r = await send("discovery", `${base}/.well-known/oauth-authorization-server`, {});
  expectStatus("discovery", r.status, 200);
  if (r.body?.issuer !== base) throw new CheckError("discovery: the issuer is not the API URL");
  if (r.body?.device_authorization_endpoint !== expect.device_authorization_endpoint) {
    throw new CheckError("discovery: the device authorization endpoint is not the environment's");
  }
  if (r.body?.token_endpoint !== expect.token_endpoint) {
    throw new CheckError("discovery: the token endpoint is not the environment's");
  }
  return expect;
}

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export interface SignIn {
  endpoints: OAuthEndpoints;
  clientId: string;
  /** The environment file's verification URL (verificationUriFromEnv); required for the device flow. */
  verificationUri: string | undefined;
  log: Log;
  /** For tests; defaults to real time. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * RFC 8628 device flow. Prints the environment file's verification URL and the
 * user code; the provider's verification URLs are never printed, and the user
 * code must be a string in WorkOS's documented format that overlaps no
 * credential this run holds.
 */
export async function deviceSignIn(s: SignIn): Promise<{ access_token: string; refresh_token?: string }> {
  if (!s.verificationUri) {
    throw new CheckError(
      "the device flow needs LOOKOUT_CHECK_VERIFICATION_URI in the environment file (or use LOOKOUT_CHECK_REFRESH_TOKEN)",
    );
  }
  const d = await form("device authorization", s.endpoints.device_authorization_endpoint, { client_id: s.clientId });
  if (d.status !== 200) {
    throw new CheckError(`device authorization: HTTP ${d.status}, ${oauthCode(d.body)}`);
  }
  const deviceCode = d.body?.device_code;
  const userCode = d.body?.user_code;
  if (typeof deviceCode !== "string" || deviceCode.length < 8) {
    throw new CheckError("device authorization: the response is not a device authorization");
  }
  if (typeof userCode !== "string" || !USER_CODE.test(userCode) || !clearOf(userCode, [deviceCode, s.clientId])) {
    throw new CheckError("device authorization: the user code is not in the provider's format");
  }
  // The provider names its own page too; it must be the one the environment file trusts.
  if (d.body?.verification_uri !== s.verificationUri) {
    throw new CheckError("device authorization: the verification URL is not the environment's");
  }
  s.log("sign in", { open: s.verificationUri, user_code: userCode });
  const sleep = s.sleep ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)));
  let interval = (Number.isFinite(d.body.interval) ? d.body.interval : 5) * 1000;
  const deadline = Date.now() + (Number.isFinite(d.body.expires_in) ? d.body.expires_in : 300) * 1000;
  for (;;) {
    if (Date.now() > deadline) throw new CheckError("device authorization: the device code expired");
    await sleep(interval);
    const t = await form("token", s.endpoints.token_endpoint, {
      grant_type: DEVICE_GRANT,
      device_code: deviceCode,
      client_id: s.clientId,
    });
    if (t.status === 200 && typeof t.body?.access_token === "string") return t.body;
    const code = oauthCode(t.body);
    if (code === "slow_down") interval += 5000;
    else if (code !== "authorization_pending") throw new CheckError(`token: HTTP ${t.status}, ${code}`);
  }
}

/** Exchanges a refresh token, optionally into an organization. */
export async function refresh(
  endpoints: OAuthEndpoints,
  clientId: string,
  refreshToken: string,
  organizationId?: string,
): Promise<{ access_token: string; refresh_token?: string }> {
  const t = await form("refresh", endpoints.token_endpoint, {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
    ...(organizationId ? { organization_id: organizationId } : {}),
  });
  if (t.status !== 200 || typeof t.body?.access_token !== "string") {
    throw new CheckError(`refresh: HTTP ${t.status}, ${oauthCode(t.body)}`);
  }
  return t.body;
}

export interface IdentityCheck {
  api: string;
  /** A person's access token from the identity provider. */
  accessToken: string;
  /** A team the identity must be a member of. */
  team?: string;
  /** Issue a team token on `team`, use it, check it cannot use token routes, revoke it, and check it is refused. */
  tokens?: boolean;
  log: Log;
}

/** The team slugs of a /v1/me body, for comparison only; never printed. */
const slugsOf = (body: any): string[] =>
  Array.isArray(body?.teams) ? body.teams.map((t: any) => checked(t?.slug, SLUG)) : [];

/**
 * Calls GET /v1/me with the person's token and, with `tokens`, runs the team-token
 * lifecycle. Prints the status, the number of teams and whether `team` is one of
 * them; the user id and slugs are compared, not printed.
 */
export async function checkIdentity(c: IdentityCheck): Promise<void> {
  if (c.tokens && !c.team) throw new CheckError("the team-token check needs a team");
  const me = await api("GET /v1/me", c.api, "GET", "/v1/me", c.accessToken);
  expectStatus("GET /v1/me", me.status, 200);
  if (typeof me.body?.user?.id !== "string" || me.body.user.id === "") {
    throw new CheckError("GET /v1/me: the response names no user");
  }
  const teams = slugsOf(me.body);
  const member = c.team ? teams.includes(c.team) : undefined;
  c.log("GET /v1/me", { status: me.status, teams: teams.length, ...(c.team ? { member } : {}) });
  if (c.team && !member) throw new CheckError(`GET /v1/me: not a member of team ${c.team}`);
  if (c.tokens) await checkTeamTokens(c.api, c.accessToken, c.team!, c.log);
}

/** A token id the run can revoke: a primitive string of 32 hex digits, never a coerced object. */
const usableId = (v: unknown): v is string => typeof v === "string" && TOKEN_ID.test(v);

/** True when a 422 carries the team-token refusal, not some other validation failure. */
const isTeamTokenRefusal = (r: Reply) =>
  r.status === 422 && r.body?.error?.code === "validation_failed" && r.body?.error?.message === TEAM_TOKEN_REFUSAL;

async function checkTeamTokens(base: string, person: string, team: string, log: Log): Promise<void> {
  const tokens = `/v1/teams/${encodeURIComponent(team)}/tokens`;
  // Local names, unique per run: the only handle printed for a probe token.
  const run = `workos-check-${randomBytes(4).toString("hex")}`;
  const names = { issued: run, minted: `${run}-mint` };
  const byHand =
    `revoke it by hand: GET ${tokens} as a person lists the team's tokens by name, ` +
    `then DELETE ${tokens}/<id> as a person`;
  // Every probe asks for the shortest expiry, so anything cleanup misses lapses within a day.
  const issueBody = (name: string) => ({ name, expires_in_days: 1 });
  // Ids stay internal: they go into DELETE paths and comparisons, never into output.
  const live: { id: string; label: string }[] = [];
  let failure: unknown;

  try {
    log("team token names", { issued: names.issued, minted: names.minted });
    const issued = await api("issue team token", base, "POST", tokens, person, issueBody(names.issued));
    expectStatus("issue team token", issued.status, 201);
    // Keep the id for cleanup before anything else can fail.
    if (!usableId(issued.body?.id)) {
      throw new CheckError(
        `issue team token: the response has no usable id, so token ${names.issued} on team ${team} cannot be revoked by this run; ${byHand}`,
      );
    }
    const id: string = issued.body.id;
    live.push({ id, label: `the issued token ${names.issued}` });
    const value = issued.body?.token;
    const m = typeof value === "string" ? TOKEN_VALUE.exec(value) : null;
    if (!m || m[1] !== id) throw new CheckError("issue team token: the response is not a usable token");
    log("issue team token", { status: issued.status });

    const asToken = await api("GET /v1/me as the team token", base, "GET", "/v1/me", value);
    expectStatus("GET /v1/me as the team token", asToken.status, 200);
    const tokenTeams = slugsOf(asToken.body);
    log("GET /v1/me as the team token", { status: asToken.status });
    if (asToken.body?.user?.id !== `token:${id}`) {
      throw new CheckError("GET /v1/me as the team token: the identity is not token:<id>");
    }
    if (tokenTeams.length !== 1 || tokenTeams[0] !== team) {
      throw new CheckError(`GET /v1/me as the team token: its teams are not exactly ${team}`);
    }

    // The same body the person's issue just accepted, so a 422 cannot be a malformed body.
    const mint = await api("issue a token with the team token", base, "POST", tokens, value, issueBody(names.minted));
    if (mint.status === 201) {
      const minted = "issue a token with the team token: it was issued; team tokens must not mint tokens";
      if (usableId(mint.body?.id)) {
        live.push({ id: mint.body.id, label: `the token the team token minted, ${names.minted}` });
        throw new CheckError(minted);
      } else {
        throw new CheckError(
          `${minted}; the minted token has no usable id, so token ${names.minted} on team ${team} cannot be revoked by this run; ${byHand}`,
        );
      }
    }
    if (!isTeamTokenRefusal(mint)) {
      throw new CheckError(`issue a token with the team token: HTTP ${mint.status} without the team-token refusal`);
    }
    log("issue a token with the team token", { status: mint.status, refusal: "team token" });

    // A list has no body, so its 422 has only the one meaning.
    const list = await api("list tokens with the team token", base, "GET", tokens, value);
    if (!isTeamTokenRefusal(list)) {
      throw new CheckError(`list tokens with the team token: HTTP ${list.status} without the team-token refusal`);
    }
    log("list tokens with the team token", { status: list.status, refusal: "team token" });

    const del = await api("revoke team token", base, "DELETE", `${tokens}/${id}`, person);
    expectStatus("revoke team token", del.status, 204);
    live.splice(
      live.findIndex((t) => t.id === id),
      1,
    );
    log("revoke team token", { status: del.status });

    const after = await api("GET /v1/me with the revoked token", base, "GET", "/v1/me", value);
    expectStatus("GET /v1/me with the revoked token", after.status, 401);
    log("GET /v1/me with the revoked token", { status: after.status });
  } catch (e) {
    failure = e;
  }

  const cleanupFailures: string[] = [];
  for (const t of live) {
    try {
      const r = await api("cleanup", base, "DELETE", `${tokens}/${t.id}`, person);
      log("cleanup: revoke", { status: r.status });
      if (r.status !== 204) cleanupFailures.push(`could not revoke ${t.label} (HTTP ${r.status})`);
    } catch {
      cleanupFailures.push(`could not revoke ${t.label} (request failed)`);
    }
  }
  const cleanupNote = cleanupFailures.length ? `cleanup on team ${team}: ${cleanupFailures.join("; ")}; ${byHand}` : "";
  if (failure !== undefined) {
    const reason = failure instanceof CheckError ? failure.message : "unexpected error";
    throw new CheckError(cleanupNote ? `${reason}; ${cleanupNote}` : reason);
  } else if (cleanupNote) {
    throw new CheckError(cleanupNote);
  }
}
