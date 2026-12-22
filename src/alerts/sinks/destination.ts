// Where a channel may send. The webhook URL is customer input, so the same
// policy runs in three places:
//
// - at channel creation (src/domain/requests.ts), on the URL alone;
// - before every delivery, on the URL and, for a generic webhook, every
//   address its hostname resolves to;
// - at connect time, inside the socket's own address lookup (guardedFetch), so
//   the address a connection uses is one that was checked. A DNS answer that
//   changes between the pre-delivery check and the connection (rebinding) is
//   checked again, not trusted.
//
// discord and slack are bound to their providers' webhook hosts and paths. A
// generic webhook must not reach loopback, private, link-local, CGNAT,
// multicast or reserved addresses, whether written as an IP literal or
// resolved from its hostname. TLS still verifies the hostname: the pinned
// address only decides where the socket goes. Network egress controls on the
// delivery Lambdas are the second layer (src/alerts/README.md).
//
// Errors never quote the URL or its host.
import { lookup } from "node:dns/promises";
import { Agent, request as httpsRequest } from "node:https";
import type { IncomingMessage } from "node:http";
import { BlockList, isIP, type LookupFunction } from "node:net";
import type { ChannelType } from "../types.js";
import { PermanentError, RetryableError } from "./http.js";

const DISCORD_HOSTS = new Set(["discord.com", "discordapp.com", "canary.discord.com", "ptb.discord.com"]);
const SLACK_HOSTS = new Set(["hooks.slack.com"]);

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const)
  blocked.addSubnet(net, prefix, "ipv6");

/** Whether an IP address is one a customer webhook must not reach. */
export function isBlockedAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return blocked.check(mapped[1], "ipv4");
  const family = isIP(ip);
  if (family === 4) return blocked.check(ip, "ipv4");
  if (family === 6) return blocked.check(ip, "ipv6");
  return true;
}

export type Resolver = (host: string) => Promise<string[]>;
export const dnsResolver: Resolver = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** A lookup that has not answered in this long fails retryably, inside the delivery's time budget. */
export const DNS_TIMEOUT_MS = 2000;

/** `resolve(host)`, failing with code ETIMEOUT after `ms`. */
export async function resolveBounded(resolve: Resolver, host: string, ms = DNS_TIMEOUT_MS): Promise<string[]> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("lookup timed out"), { code: "ETIMEOUT" })), ms);
  });
  try {
    return await Promise.race([resolve(host), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** A lookup failure as a classified error: a name that does not exist is permanent. */
function lookupError(err: unknown): PermanentError | RetryableError {
  const code = (err as { code?: unknown }).code;
  if (code === "ENOTFOUND") {
    return new PermanentError("webhook channel host does not resolve");
  } else {
    const known = typeof code === "string" && /^E[A-Z]{2,20}$/.test(code) ? code : "error";
    return new RetryableError(`webhook channel host lookup failed (${known})`);
  }
}

const NON_PUBLIC = "webhook channel URL resolves to a non-public address";

/**
 * Why a channel URL is refused, from the URL alone, or undefined when it is
 * acceptable. Shared by channel creation and delivery. Never quotes the URL.
 */
export function destinationProblem(type: ChannelType, url: string): string | undefined {
  if (!URL.canParse(url)) return `${type} channel URL is not a valid https URL`;
  const u = new URL(url);
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "" || u.hostname === "") {
    return `${type} channel URL is not a valid https URL`;
  }
  if (type === "discord") {
    return DISCORD_HOSTS.has(u.hostname) && u.pathname.startsWith("/api/webhooks/") && u.port === ""
      ? undefined
      : "discord channel URL is not a Discord webhook";
  } else if (type === "slack") {
    return SLACK_HOSTS.has(u.hostname) && /^\/(services|triggers)\//.test(u.pathname) && u.port === ""
      ? undefined
      : "slack channel URL is not a Slack incoming webhook";
  } else {
    const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) {
      return "webhook channel URL names a non-public host";
    }
    return isIP(host) && isBlockedAddress(host) ? NON_PUBLIC : undefined;
  }
}

export function assertDiscordUrl(url: string): void {
  const problem = destinationProblem("discord", url);
  if (problem) throw new PermanentError(problem);
}

export function assertSlackUrl(url: string): void {
  const problem = destinationProblem("slack", url);
  if (problem) throw new PermanentError(problem);
}

/** A generic webhook: the URL passes the policy, and no address its host resolves to is blocked. */
export async function assertPublicWebhook(url: string, resolve: Resolver): Promise<void> {
  const problem = destinationProblem("webhook", url);
  if (problem) throw new PermanentError(problem);
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host)) return;
  let addresses: string[];
  try {
    addresses = await resolveBounded(resolve, host);
  } catch (err) {
    throw lookupError(err);
  }
  if (addresses.length === 0 || addresses.some(isBlockedAddress)) throw new PermanentError(NON_PUBLIC);
}

/**
 * A socket address lookup that resolves through `resolve`, refuses the whole
 * answer when any address fails `allow`, and otherwise hands the socket only
 * those checked addresses. Used as the `lookup` of every outgoing connection.
 */
export function guardedLookup(resolve: Resolver, allow: (ip: string) => boolean): LookupFunction {
  type Callback = (
    err: Error | null,
    address?: string | { address: string; family: number }[],
    family?: number,
  ) => void;
  return ((hostname: string, options: { family?: number | string; all?: boolean }, callback: Callback) => {
    resolveBounded(resolve, hostname).then(
      (addresses) => {
        if (addresses.length === 0 || !addresses.every(allow)) {
          callback(new PermanentError(NON_PUBLIC));
          return;
        }
        const want =
          options.family === 4 || options.family === "IPv4"
            ? 4
            : options.family === 6 || options.family === "IPv6"
              ? 6
              : 0;
        const answers = addresses
          .map((address) => ({ address, family: isIP(address) }))
          .filter((a) => want === 0 || a.family === want);
        if (answers.length === 0) {
          callback(Object.assign(new Error("no address of the requested family"), { code: "ENOTFOUND" }));
        } else if (options.all) {
          callback(null, answers);
        } else {
          callback(null, answers[0].address, answers[0].family);
        }
      },
      (err) => callback(lookupError(err)),
    );
  }) as LookupFunction;
}

/** Response bodies past this are not kept: the clients only read short receipts. */
const MAX_RESPONSE_BYTES = 64 * 1024;

function toResponse(res: IncomingMessage, body: Buffer): Response {
  const headers = new Headers();
  for (const [k, v] of Object.entries(res.headers)) {
    if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  const status = res.statusCode ?? 502;
  const empty = status === 204 || status === 205 || status === 304;
  return new Response(empty ? null : new Uint8Array(body), {
    status: status < 200 || status > 599 ? 502 : status,
    headers,
  });
}

export interface GuardedFetchOptions {
  resolve?: Resolver;
  /** Which addresses a connection may use. Default: not isBlockedAddress. */
  allow?: (ip: string) => boolean;
}

/**
 * A fetch for channel deliveries whose every connection goes through
 * guardedLookup: an address that fails the policy is never connected to, and
 * an IP-literal host is checked before the request. https only; redirects are
 * never followed (the caller treats a 3xx as permanent). Implements the subset
 * of fetch the clients use: method, string body, plain-object headers, signal.
 */
export function guardedFetch(opts: GuardedFetchOptions = {}): typeof fetch {
  const allow = opts.allow ?? ((ip: string) => !isBlockedAddress(ip));
  const lookupFn = guardedLookup(opts.resolve ?? dnsResolver, allow);
  const agent = new Agent({ keepAlive: true, lookup: lookupFn } as ConstructorParameters<typeof Agent>[0]);
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.protocol !== "https:") throw new PermanentError("channel URL is not a valid https URL");
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host) && !allow(host)) throw new PermanentError(NON_PUBLIC);
    const body = init.body === undefined || init.body === null ? undefined : String(init.body);
    const headers: Record<string, string> = { ...((init.headers ?? {}) as Record<string, string>) };
    if (body !== undefined) headers["content-length"] = String(Buffer.byteLength(body));
    return new Promise<Response>((resolve, reject) => {
      const req = httpsRequest(
        url,
        { method: init.method ?? "GET", headers, agent, lookup: lookupFn, signal: init.signal ?? undefined },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size <= MAX_RESPONSE_BYTES) chunks.push(chunk);
          });
          res.on("end", () => resolve(toResponse(res, Buffer.concat(chunks))));
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  }) as typeof fetch;
}
