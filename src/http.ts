// Serves the app over node:http, for local runs and the tests.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { MAX_BODY_BYTES, type ApiRequest, type ApiResponse } from "./app.js";

export type Handler = (req: ApiRequest) => Promise<ApiResponse>;

/** Reads at most limit + 1 bytes and discards the rest, so an oversized body is detected without buffering it. */
async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    if (size > limit) continue;
    chunks.push(c as Buffer);
    size += (c as Buffer).length;
  }
  return Buffer.concat(chunks).subarray(0, limit + 1);
}

export function toApiRequest(req: IncomingMessage, raw: Buffer): ApiRequest {
  const body = raw.toString("utf8");
  const target = req.url ?? "/";
  // Appended, not resolved: `//x` is a path here, as it is behind the gateway, never a host.
  const url = target.startsWith("/") ? new URL(`http://localhost${target}`) : new URL(target, "http://localhost");
  const headers: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
  return {
    method: req.method ?? "GET",
    path: url.pathname,
    query: url.searchParams,
    headers,
    body: body || undefined,
    ...(raw.length ? { rawBody: raw } : {}),
    ...(req.socket.remoteAddress ? { sourceIp: req.socket.remoteAddress } : {}),
  };
}

export function createHttpServer(handler: Handler): Server {
  return createServer(async (req, res) => {
    let out: ApiResponse;
    try {
      out = await handler(toApiRequest(req, await readBody(req, MAX_BODY_BYTES)));
    } catch {
      out = {
        status: 500,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ error: { code: "internal", message: "internal error" } }),
      };
    }
    res.writeHead(out.status, out.headers);
    res.end(out.body);
  });
}

export interface Listening {
  url: string;
  server: Server;
  close(): Promise<void>;
}

export async function listen(server: Server, port = 0, host = "127.0.0.1"): Promise<Listening> {
  await new Promise<void>((ok) => server.listen(port, host, ok));
  const url = `http://${host}:${(server.address() as AddressInfo).port}`;
  return {
    url,
    server,
    close: () =>
      new Promise((ok) => {
        server.close(() => ok());
        server.closeAllConnections();
      }),
  };
}
