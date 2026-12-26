// What anyone may read without a token, so an agent that has only this host's address can find out what it offers:
// the index (GET /), the contract (GET /openapi.json) and the plans (GET /plans). The bodies come from configuration
// and the plan catalogue alone; none of them reads a store or calls Stripe.
//
// This module also decides what a browser page on another site may read (CORS): these, the public pages
// src/mcp/front.ts serves, and the 404 of a page that does not exist. API Gateway's own cors_configuration would apply to every route, so it stays unset.
import type { ApiRequest } from "./app.js";
import { documentedOperations, spec } from "./contract/openapi.js";
import { PLANS, UNCLAIMED_PLAN, type PlanPrice } from "./domain/plans.js";
import type { Handler } from "./http.js";
import type { Logger } from "./log.js";
import { API_SOURCE } from "./mcp/source.js";

export interface PublicInfo {
  /** This API's public URL, with no trailing slash; never derived from a request. */
  url: string;
  networks: string[];
  /** Whether src/mcp/front.ts serves /mcp, /connect, /start.md, /llms.txt and /auth.md. */
  mcp: boolean;
  /** Whether POST /v1/signup opens accounts. */
  signup: boolean;
  /** off: no Stripe configuration, so nothing is for sale. paused: new checkouts are refused for now. */
  billing: "on" | "paused" | "off";
}

/** The answers change only with a deploy, and are the same for everyone. */
export const PUBLIC_CACHE_CONTROL = "public, max-age=300";

/** GET /: the contract's ApiIndex schema. */
export function indexDocument(info: PublicInfo) {
  const link = (path: string, description: string) => ({ url: info.url + path, description });
  return {
    name: "Dalmatian API",
    description:
      "Smart contract monitoring that a coding agent sets up. It only alerts: it never signs a transaction or changes a contract.",
    links: {
      ...(info.mcp
        ? {
            docs: link("/start.md", "How an agent sets a person up, as Markdown. Read this first."),
            llms: link("/llms.txt", "The same entry point in the llms.txt format."),
            auth: link(
              "/auth.md",
              "How an agent opens an account, signs a person in and handles a token, as Markdown.",
            ),
          }
        : {}),
      openapi: link("/openapi.json", "The OpenAPI 3.1 description of this API."),
      plans: link("/plans", "Plans, prices and limits, and how an agent starts an upgrade. No token needed."),
      ...(info.billing === "on"
        ? {
            upgrade: link(
              "/v1/teams/{team}/upgrade",
              "POST with a token starts an upgrade and returns a checkout URL for a person to open and pay.",
            ),
          }
        : {}),
      authorization: link(
        "/.well-known/oauth-authorization-server",
        "Where a person signs in (OAuth device flow). Send the token as Authorization: Bearer <token>.",
      ),
      ...(info.signup
        ? { signup: link("/v1/signup", "POST opens an account without a sign-in and returns its token once.") }
        : {}),
      ...(info.mcp
        ? {
            mcp: link("/mcp", "The MCP endpoint. It has a sign-in of its own."),
            mcp_authorization: link("/.well-known/oauth-protected-resource", "Where an MCP client signs in."),
            connect: link("/connect", "The steps for a person to add the MCP endpoint to Claude."),
          }
        : {}),
      source: { url: API_SOURCE, description: "The source code and its documentation." },
    },
    routes: documentedOperations(openapiDocument(info.url).paths).map(({ method, path, summary }) => ({
      method,
      path,
      summary,
    })),
  };
}

/**
 * GET /openapi.json: the contract the responses are checked against, with this deployment's address and without the
 * webhook, which only Stripe calls.
 */
export function openapiDocument(url: string) {
  const { openapi, info, paths, ...rest } = spec;
  const { "/webhooks/stripe": _stripeOnly, ...callable } = paths;
  return { openapi, info, servers: [{ url }], ...rest, paths: callable };
}

/** The amount as a person reads it, such as "99.00 USD per month"; `amount` alone is easy to misread. */
export function priceText(p: PlanPrice): string {
  if (p.amount === 0) {
    return "free";
  } else {
    const currency = p.currency.toUpperCase();
    const digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits;
    const every = p.interval_count === 1 ? `per ${p.interval}` : `every ${p.interval_count} ${p.interval}s`;
    return `${(p.amount / 10 ** (digits ?? 2)).toFixed(digits ?? 2)} ${currency} ${every}`;
  }
}

function upgradeDocument(info: PublicInfo) {
  if (info.billing === "on") {
    return {
      available: true,
      plans: PLANS.filter((p) => p.lookupKey !== null).map((p) => p.id),
      method: "POST",
      url: `${info.url}/v1/teams/{team}/upgrade`,
      steps: [
        "Get a token of a member of the team: a person's sign-in or a team token. An unclaimed account must be claimed first.",
        "Show the person the plan and its price, and go on only if they agree.",
        'POST the plan, such as {"plan":"pro"}, to the url above with the team\'s slug and the token as a bearer.',
        "Give the url in the answer to the person. They pay on Stripe's page; an agent cannot pay and never sees the card.",
        "GET the same address about every 10 seconds while upgrade.state is reserving, pending or processing. The link works for an hour. Stop at any other state and tell the person what it means:",
        "processing for more than 5 minutes: the checkout was completed but the upgrade is not confirmed. Stop, tell the person, and do not start another upgrade. Check once more when they ask. If it still says processing, offer to report it with POST /v1/teams/{team}/feedback.",
        "complete: the team has the new limit.",
        "expired or abandoned: the checkout ended and nothing was charged. The plan did not change. POST again for a new link only if the person still wants the plan.",
        "failed: the subscription ended before it became active. The plan did not change. POST again for a new link only if the person still wants the plan.",
        "duplicate: the team already had a paid subscription. The second one is canceled and its payment refunded automatically, which may still be under way. Do not start another upgrade.",
      ],
    };
  } else {
    return {
      available: false,
      reason:
        info.billing === "paused"
          ? "New upgrades are paused on this deployment."
          : "This deployment does not sell plans.",
    };
  }
}

/** GET /plans: the contract's PublicPlans schema. A deployment without billing states no price for a paid plan. */
export function plansDocument(info: PublicInfo) {
  return {
    networks: info.networks,
    plans: PLANS.filter((p) => info.signup || p !== UNCLAIMED_PLAN).map((p) => ({
      plan: p.id,
      name: p.name,
      description: p.description,
      limits: { monitors: p.limit },
      price: p.lookupKey !== null && info.billing === "off" ? null : { ...p.price, display: priceText(p.price) },
    })),
    upgrade: upgradeDocument(info),
  };
}

/** The app's own public reads, and the ones the MCP front adds. Every other path is left as it is. */
const APP_READS = ["/", "/openapi.json", "/plans", "/.well-known/oauth-authorization-server"];
const MCP_READS = [
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/llms.txt",
  "/start.md",
];
export const publicReads = (mcp: boolean): string[] => (mcp ? [...APP_READS, ...MCP_READS] : APP_READS);

/**
 * Any site may read the public paths, and never with credentials. They answer everyone alike and ignore the token
 * and cookies, so a page learns nothing that curl does not. `*` in Allow-Headers does not cover Authorization, so a
 * browser refuses to send a bearer from another site.
 */
export const CORS_HEADERS = { "access-control-allow-origin": "*" };
const PREFLIGHT_HEADERS = {
  ...CORS_HEADERS,
  "access-control-allow-methods": "GET, HEAD",
  "access-control-allow-headers": "*",
  "access-control-max-age": "3600",
};

/**
 * The headers of the app's "no route" answer. A page on another site may read it for a GET without credentials, so an
 * agent that guessed an address sees a 404 and not a network failure.
 * Only for a path of one segment, such as /pricing. Anyone can already know which routes of that shape exist, even
 * /mcp, which needs a sign-in, so the header gives nothing away. Deeper paths are all left alike: a header on
 * /webhooks/x and none on /webhooks/stripe would show which of the two exists.
 */
export function noRouteHeaders(req: ApiRequest, otherMethodExists: boolean): Record<string, string> {
  const credentials = req.headers.authorization !== undefined || req.headers.cookie !== undefined;
  const readable = req.method === "GET" && /^\/[^/]+$/.test(req.path) && !otherMethodExists && !credentials;
  return readable ? CORS_HEADERS : {};
}

/**
 * Adds CORS, OPTIONS and HEAD to the public reads. HEAD is answered as GET: both transports drop the body and keep
 * its length. A path that is not listed, or another method, reaches `next` untouched and its answer comes back untouched.
 */
export function withPublicReads(next: Handler, mcp: boolean, logger: Logger): Handler {
  const paths = new Set(publicReads(mcp));
  return async (req) => {
    const method = req.method.toUpperCase();
    if (paths.has(req.path) && method === "OPTIONS") {
      logger.info("request", { method, route: req.path, status: 204, ms: 0 });
      return { status: 204, headers: { ...PREFLIGHT_HEADERS, allow: "GET, HEAD, OPTIONS" } };
    } else if (paths.has(req.path) && (method === "GET" || method === "HEAD")) {
      const res = await next({ ...req, method: "GET" });
      return { ...res, headers: { ...res.headers, ...CORS_HEADERS } };
    } else {
      return next(req);
    }
  };
}
