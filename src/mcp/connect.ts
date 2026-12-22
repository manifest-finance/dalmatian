// The connect page, and the page where a person adds an alert channel. A webhook URL must not
// pass through a chat, so connect_channel (tools.ts) hands out a link instead. The link alone
// grants nothing: the page signs the visitor in and goes on only for the person who asked for it.
//
// Each link has its own cookie, so two links open in one browser do not disturb each other. It
// holds a random value `s`. Three values come from it, each a hash of a label and `s`, so knowing
// one gives none of the others: the PKCE verifier, the OAuth state, and the session that ties the
// link to this browser once its person has signed in.
import { createHash, randomBytes } from "node:crypto";
import type { ApiRequest, ApiResponse } from "../app.js";
import { channelExists, CHANNELS_FULL } from "../domain/limits.js";
import { ApiError } from "../errors.js";
import { LINK_MINUTES, type ChannelLink } from "../store/types.js";
import { apiFor } from "./api.js";
import type { FrontDeps } from "./front.js";
import {
  connectedPage,
  expiredPage,
  formPage,
  guidePage,
  KEY_SHOWN_ONCE,
  pageHeaders,
  rejectedUrl,
  signInFailedPage,
  wrongAccountPage,
  type ChannelView,
} from "./html.js";

const COOKIE = "__Host-lookout_connect";
const WORKOS_TIMEOUT_MS = 5000;
const sha256 = (s: string) => createHash("sha256").update(s).digest("base64url");
const derive = (label: "pkce" | "state" | "session", s: string) => sha256(`${label}:${s}`);
/** `id` has matched LINK_ID, so it is safe in the pattern. */
const cookieOf = (req: ApiRequest, id: string) =>
  new RegExp(`(?:^|;\\s*)${COOKIE}_${id}=([\\w-]{43})(?:;|$)`).exec(req.headers.cookie ?? "")?.[1];
const pathOf = (id: string) => `/connect/${id}`;
const LINK_ID = /^[\w-]{43}$/;

/** A request's route, as the log names it, and what answers it. */
export type Matched = [route: string, answer: () => Promise<ApiResponse>];

/** The returned function gives null for a request that is not for one of these pages. */
export function createConnectPages(deps: FrontDeps): (req: ApiRequest) => Matched | null {
  const { appAs, stores, config, browserVerifier, logger, now = Date.now } = deps;
  const request = deps.fetch ?? fetch;
  const redirectUri = `${config.publicUrl}/connect/callback`;
  const origin = new URL(config.publicUrl).origin;

  const signIn = (id: string, anotherAccount: boolean): ApiResponse => {
    const s = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({
      client_id: config.workosClientId,
      provider: "authkit",
      response_type: "code",
      redirect_uri: redirectUri,
      state: `${id}.${derive("state", s)}`,
      code_challenge: sha256(derive("pkce", s)),
      code_challenge_method: "S256",
      ...(anotherAccount ? { max_age: "0" } : {}),
    });
    return {
      status: 302,
      headers: {
        ...pageHeaders(),
        location: `${config.workosApiUrl}/user_management/authorize?${query}`,
        "set-cookie": `${COOKIE}_${id}=${s}; Path=/; Max-Age=${LINK_MINUTES * 60}; Secure; HttpOnly; SameSite=Lax`,
      },
    };
  };

  /** The WorkOS user behind an authorization code, or null when WorkOS refuses it. */
  const userFor = async (code: string, s: string): Promise<string | null> => {
    const res = await request(`${config.workosApiUrl}/user_management/authenticate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_id: config.workosClientId,
        grant_type: "authorization_code",
        code,
        code_verifier: derive("pkce", s),
      }),
      redirect: "error",
      signal: AbortSignal.timeout(WORKOS_TIMEOUT_MS),
    });
    if (!res.ok) {
      logger.error("channel page sign-in refused", { status: res.status });
      return null;
    }
    const { access_token } = (await res.json()) as { access_token?: unknown };
    const identity = typeof access_token === "string" ? await browserVerifier.verify(access_token) : null;
    if (!identity) logger.error("channel page sign-in refused", { error: "token_not_accepted" });
    return identity?.id ?? null;
  };

  const callback = async (req: ApiRequest): Promise<ApiResponse> => {
    const [, id, state] = /^([\w-]{43})\.([\w-]{43})$/.exec(req.query.get("state") ?? "") ?? [];
    const s = id && cookieOf(req, id);
    // Only the browser that started this sign-in may finish it.
    if (!s || state !== derive("state", s)) return signInFailedPage(400);
    // Before WorkOS is asked: anyone can make up a cookie and the state that matches it, but not a link.
    const link = await stores.links.get(id, now());
    if (!link) return expiredPage();
    const code = req.query.get("code");
    if (!code) {
      const error = req.query.get("error") ?? "";
      logger.error("channel page sign-in refused", { error: /^[a-z_]{1,64}$/.test(error) ? error : "unknown" });
    }
    const user = code ? await userFor(code, s) : null;
    if (!user) return signInFailedPage(400, pathOf(id));
    if (user !== link.identity.id) return wrongAccountPage(pathOf(id));
    await stores.links.bind(id, derive("session", s));
    return { status: 303, headers: { ...pageHeaders(), location: pathOf(id) } };
  };

  const submit = async (req: ApiRequest, link: ChannelLink, view: ChannelView): Promise<ApiResponse> => {
    let signingKey: string | undefined;
    const secret = (new URLSearchParams(req.body ?? "").get("url") ?? "").trim();
    try {
      const added = await apiFor(appAs, link.identity)("POST", `/v1/teams/${encodeURIComponent(link.team)}/channels`, {
        body: { name: link.name, type: link.type, secret },
      });
      signingKey = added.signing_key;
    } catch (e) {
      if (!(e instanceof ApiError) || e.code !== "validation_failed") throw e;
      // Also what a retry gets when the channel was added but the link could not be marked spent.
      if (e.message === channelExists(link.name)) {
        return formPage(
          view,
          `A channel named ${link.name} already exists. If you just connected it, go back to the chat. Otherwise ask Claude for a link with another name.${link.type === "webhook" ? ` ${KEY_SHOWN_ONCE}` : ""}`,
        );
      }
      return formPage(view, e.message === CHANNELS_FULL ? `${e.message}.` : rejectedUrl(link.type));
    }
    try {
      await stores.links.spend(link.id);
    } catch (e) {
      // A signing key is shown only now, so its page must still be. The link expires by itself.
      if (!signingKey) throw e;
      logger.error("channel link not marked spent", { error: e instanceof Error ? e.name : "unknown" });
    }
    return connectedPage(view, signingKey);
  };

  const channel = async (req: ApiRequest, id: string): Promise<ApiResponse> => {
    if (!LINK_ID.test(id)) return expiredPage();
    if (req.method === "POST" && req.headers.origin !== origin) return signInFailedPage(403, pathOf(id));
    const link = await stores.links.get(id, now());
    if (!link) return expiredPage();
    const s = cookieOf(req, id);
    const bound = s !== undefined && link.session === derive("session", s);
    if (!bound && link.spent) return expiredPage();
    const anotherAccount = req.query.get("account") === "other";
    if (req.method === "GET" && (!bound || anotherAccount)) return signIn(id, anotherAccount);
    if (!bound) return signInFailedPage(403, pathOf(id));
    const { teams } = await apiFor(appAs, link.identity)("GET", "/v1/me");
    const team = teams.find((t: { slug: string }) => t.slug === link.team);
    if (!team) return expiredPage();
    const view = { path: pathOf(id), team: team.name as string, name: link.name, type: link.type };
    if (link.spent) return connectedPage(view);
    return req.method === "POST" ? submit(req, link, view) : formPage(view);
  };

  return (req) => {
    const id = /^\/connect\/([^/]+)$/.exec(req.path)?.[1];
    if (req.method === "GET" && req.path === "/connect") {
      return ["/connect", async () => guidePage(`${config.publicUrl}/mcp`)];
    }
    if (req.method === "GET" && id === "callback") return ["/connect/callback", () => callback(req)];
    if (id && ["GET", "POST"].includes(req.method)) return ["/connect/{id}", () => channel(req, id)];
    return null;
  };
}
