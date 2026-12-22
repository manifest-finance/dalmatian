// The test server with the MCP front (src/mcp/front.ts) over it, and local keys standing in for
// AuthKit (MCP tokens) and WorkOS User Management (the CLI's tokens).
import { createHash } from "node:crypto";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { appAs, createApp } from "../../src/app.js";
import { JwtVerifier } from "../../src/auth/jwt.js";
import { ChainVerifier } from "../../src/auth/verifier.js";
import { mcpVerifier } from "../../src/config.js";
import { createFront } from "../../src/mcp/front.js";
import { startTestServer, USERS, type TestServer, type TestServerOptions } from "./server.js";

const CLIENT = "client_test";
export const MCP_CONFIG = {
  publicUrl: "https://lookout.test",
  authkitDomain: "https://authkit.test",
  workosClientId: CLIENT,
  workosApiUrl: "https://workos.test",
};
const CLI_ISSUER = `${MCP_CONFIG.workosApiUrl}/user_management/${CLIENT}`;

type Claims = Record<string, unknown>;
export interface LogLine {
  msg: string;
  fields?: Record<string, unknown>;
}
export interface McpTestServer extends TestServer {
  /** An MCP access token as AuthKit issues it. */
  token(claims?: Claims): Promise<string>;
  /** A User Management access token, as the CLI holds. */
  cliToken(claims?: Claims): Promise<string>;
  /** A 2026-07-28 request to /mcp, signed in as USERS.dev unless `token` is given; null sends none. */
  rpc(
    method: string,
    params?: Claims,
    o?: { token?: string | null; headers?: Record<string, string> },
  ): Promise<{ status: number; headers: Headers; body: any }>;
  /** Calls a tool and parses its text content. */
  callTool(name: string, args?: Claims, token?: string): Promise<{ isError: boolean; data: any }>;
  logs: LogLine[];
  /**
   * WorkOS as the channel page sees it. It accepts a code equal to the PKCE challenge it was issued for, and signs
   * in `user`; null refuses every code.
   */
  workos: { user: string | null; requests: { url: string; body: any }[] };
}

export async function startMcpServer(opts: TestServerOptions = {}): Promise<McpTestServer> {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }] });
  const sign = (iss: string, claims: Claims) =>
    new SignJWT({ iss, sub: USERS.dev.id, ...claims })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
  const logs: LogLine[] = [];
  const cliToken = (claims: Claims = {}) => sign(CLI_ISSUER, { client_id: CLIENT, ...claims });
  const workos: McpTestServer["workos"] = { user: USERS.dev.id, requests: [] };
  const workosFetch = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    workos.requests.push({ url, body });
    const challenge = createHash("sha256").update(String(body.code_verifier)).digest("base64url");
    if (workos.user === null || body.code !== challenge)
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    return Response.json({ access_token: await cliToken({ sub: workos.user }), refresh_token: "refresh-secret" });
  }) as typeof fetch;

  const server = await startTestServer({
    ...opts,
    wrap: (base) => {
      const logger = {
        info: (msg: string, fields?: Claims) => {
          logs.push({ msg, fields });
          base.logger.info(msg, fields);
        },
        error: (msg: string, fields?: Claims) => void logs.push({ msg, fields }),
      };
      const cli = new JwtVerifier({ issuer: CLI_ISSUER, jwksUrl: "x:", clientId: CLIENT, keys });
      const deps = { ...base, logger, verifier: new ChainVerifier([base.verifier, cli]) };
      return createFront({
        app: createApp(deps),
        appAs: appAs(deps),
        stores: base.stores,
        config: MCP_CONFIG,
        verifier: mcpVerifier(MCP_CONFIG, keys),
        browserVerifier: cli,
        fetch: workosFetch,
        logger,
        now: base.now,
      });
    },
  });

  const token = (claims: Claims = {}) =>
    sign(MCP_CONFIG.authkitDomain, { aud: `${MCP_CONFIG.publicUrl}/mcp`, client_id: "client_claude", ...claims });
  const rpc: McpTestServer["rpc"] = async (method, params = {}, o = {}) => {
    const bearer = o.token === undefined ? await token() : o.token;
    const res = await fetch(`${server.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
        ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }),
        ...o.headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined };
  };

  return {
    ...server,
    logs,
    token,
    cliToken,
    workos,
    rpc,
    callTool: async (name, args = {}, bearer) => {
      const { body } = await rpc("tools/call", { name, arguments: args }, { token: bearer });
      if (!body?.result) throw new Error(`${name} returned no result: ${JSON.stringify(body)}`);
      return { isError: body.result.isError === true, data: JSON.parse(body.result.content[0].text) };
    },
  };
}
