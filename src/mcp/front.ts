// What the MCP server adds in front of the control plane: the MCP endpoint, the
// metadata that tells a client where to sign in, the /connect pages, /start.md, /llms.txt and the redirects
// /get-started.md and /auth.md. Every other request goes to the app unchanged.
// None of this is in api/openapi.yaml, which is the CLI's contract.
import type { ApiRequest, ApiResponse, AppAs } from "../app.js";
import type { TokenVerifier } from "../auth/verifier.js";
import type { Handler } from "../http.js";
import type { Logger } from "../log.js";
import type { Stores } from "../store/types.js";
import { createConnectPages, type Matched } from "./connect.js";
import { failedPage } from "./html.js";
import { CONNECTOR_NAME } from "./name.js";
import { createMcpServer } from "./server.js";
import { authGuide, llmsPage, movedToStart, startPage } from "./start.js";

export interface McpConfig {
  /** This API's public URL, with no trailing slash; the MCP endpoint is <publicUrl>/mcp. */
  publicUrl: string;
  /** The AuthKit origin that signs people in for an MCP client and issues its tokens. */
  authkitDomain: string;
  workosClientId: string;
  workosApiUrl: string;
}

export interface FrontDeps {
  app: Handler;
  appAs: AppAs;
  stores: Stores;
  config: McpConfig;
  /** Accepts MCP access tokens only (mcpVerifier in src/config.ts). */
  verifier: TokenVerifier;
  /** Accepts the User Management tokens the channel page's own sign-in gets. */
  browserVerifier: TokenVerifier;
  /** For WorkOS; a test seam. */
  fetch?: typeof fetch;
  logger: Logger;
  now?: () => number;
}

const METADATA = "/.well-known/oauth-protected-resource";

const json = (status: number, body: unknown, headers: Record<string, string> = {}): ApiResponse => ({
  status,
  headers: { ...headers, "content-type": "application/json" },
  body: JSON.stringify(body),
});
const refuse = (status: number, code: string, message: string, headers?: Record<string, string>) =>
  json(status, { error: { code, message } }, headers);

export function createFront(deps: FrontDeps): Handler {
  const { app, config, verifier, logger } = deps;
  const server = createMcpServer(deps);
  const pages = createConnectPages(deps);
  // A browser page may call the endpoint only from these; Claude's own servers send no Origin.
  const origins = [new URL(config.publicUrl).origin, "https://claude.ai"];
  const challenge = `Bearer error="invalid_token", error_description="Sign in to Dalmatian", resource_metadata="${config.publicUrl}${METADATA}/mcp"`;

  const mcp = async (req: ApiRequest): Promise<ApiResponse> => {
    const origin = req.headers.origin;
    if (origin !== undefined && !origins.includes(origin)) return refuse(403, "forbidden", "origin not allowed");
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const identity = token ? await verifier.verify(token) : null;
    if (!identity) return refuse(401, "unauthorized", "sign in to Dalmatian", { "www-authenticate": challenge });
    if (req.method.toUpperCase() !== "POST") {
      return refuse(405, "method_not_allowed", "the MCP endpoint answers POST", { allow: "POST" });
    }
    // MCP dropped batches in 2025-06-18, but the SDK still takes them from older clients, and one that cancels
    // its own call is never answered: it would hold the Lambda until it times out.
    if (/^\s*\[/.test(req.body ?? "")) {
      return json(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "batches are not supported" } });
    }
    return server(req, identity);
  };

  // Public pages for agents, with no secret in them.
  const agentPages: Record<string, () => Promise<ApiResponse>> = {
    "/start.md": async () => startPage(config),
    "/llms.txt": async () => llmsPage(config),
    "/get-started.md": async () => movedToStart(config),
    "/auth.md": async () => authGuide(),
  };

  return async (req) => {
    if (req.method === "GET" && (req.path === METADATA || req.path === `${METADATA}/mcp`)) {
      return json(200, {
        resource: `${config.publicUrl}/mcp`,
        resource_name: CONNECTOR_NAME,
        authorization_servers: [config.authkitDomain],
        bearer_methods_supported: ["header"],
      });
    }
    const start: Matched | null =
      req.method === "GET" && Object.hasOwn(agentPages, req.path) ? [req.path, agentPages[req.path]] : null;
    const connect = pages(req);
    const page = connect ?? start;
    if (!page && req.path !== "/mcp") return app(req);
    const [route, answer]: Matched = page ?? ["/mcp", () => mcp(req)];
    const started = Date.now();
    let res: ApiResponse;
    try {
      res = await answer();
    } catch (e) {
      logger.error("request failed", { route, detail: (e as Error)?.stack ?? String(e) });
      // failedPage is HTML about a channel link, so only the /connect pages answer with it.
      res = connect ? failedPage() : refuse(500, "internal", "internal error");
    }
    logger.info("request", { method: req.method, route, status: res.status, ms: Date.now() - started });
    return res;
  };
}
