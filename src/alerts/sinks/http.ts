// Shared HTTP plumbing for the channel clients.
//
// The webhook URL is the channel's secret, and a destination's response is
// untrusted: a server, proxy or provider can echo the request target into its
// body. So no error built here carries anything but allowlisted parts: the
// client label, the method, the HTTP status, a known provider error code, or a
// known runtime error name. Response bodies are never quoted, and parse errors
// are replaced, not wrapped. Everything downstream (retry jobs, dead letters,
// logs, alarms) copies only `code`.

/** Fetch error names that may appear in a code; anything else becomes "error". */
const RUNTIME_ERRORS = new Set(["AbortError", "TimeoutError", "TypeError"]);

/** A known runtime error name, or "error". */
export const runtimeName = (err: unknown) =>
  err instanceof Error && RUNTIME_ERRORS.has(err.name) ? err.name : "error";

/** A failure worth retrying later: the retry queue redelivers the delivery job. */
export class RetryableError extends Error {
  constructor(
    /** Allowlisted parts only (see the file comment). Also the message. */
    readonly code: string,
    readonly retryAfterMs?: number,
  ) {
    super(code);
    this.name = "RetryableError";
  }
}

/**
 * The destination refused the request in a way a retry cannot fix (a deleted
 * webhook, a revoked token, a malformed URL). The delivery is dead-lettered and
 * the channel is marked unhealthy.
 */
export class PermanentError extends Error {
  constructor(
    /** Allowlisted parts only (see the file comment). Also the message. */
    readonly code: string,
    readonly status?: number,
  ) {
    super(code);
    this.name = "PermanentError";
  }
}

/**
 * A 429 asking for longer than this goes to the retry queue rather than holding
 * the destination's lane. Short, because the Lambda's time is shared with every
 * other team's deliveries in the batch.
 */
export const MAX_INLINE_WAIT_MS = 2000;
export const REQUEST_TIMEOUT_MS = 8000;

export type Sleep = (ms: number) => Promise<void>;
export const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Per-call options. `deadline` (epoch ms, wall clock) bounds the whole
 * delivery: each request's timeout and each inline wait are cut to what is
 * left, and a request is not started once it has passed.
 */
export interface CallOptions {
  deadline?: number;
}

/** Milliseconds left before the deadline, capped at `cap`. */
export function timeLeft(opts: CallOptions | undefined, cap: number): number {
  return opts?.deadline === undefined ? cap : Math.min(cap, opts.deadline - Date.now());
}

/**
 * fetch with a timeout, rethrowing a network failure as a RetryableError that
 * names only the error type. A RetryableError or PermanentError thrown by the
 * fetch itself (the guarded fetch refusing an address) passes through.
 */
export async function request(
  fetchFn: typeof fetch,
  label: string,
  url: string,
  init: RequestInit,
  opts?: CallOptions,
): Promise<Response> {
  const ms = timeLeft(opts, REQUEST_TIMEOUT_MS);
  if (ms <= 0) throw new RetryableError(`${label} deadline reached`);
  try {
    return await fetchFn(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(ms) });
  } catch (err) {
    if (err instanceof RetryableError || err instanceof PermanentError) throw err;
    throw new RetryableError(`${label} request failed (${runtimeName(err)})`);
  }
}

/** Wait inline for a short 429, if the deadline leaves room. False when it does not. */
export async function waitInline(sleep: Sleep, ms: number, opts?: CallOptions): Promise<boolean> {
  if (ms > MAX_INLINE_WAIT_MS || timeLeft(opts, Infinity) - ms < 1000) return false;
  await sleep(ms);
  return true;
}

/** The longest provider-requested delay honoured; longer requests are clamped to it. */
export const MAX_RETRY_AFTER_MS = 24 * 3600 * 1000;

/**
 * A provider's delay in seconds as milliseconds, clamped to MAX_RETRY_AFTER_MS.
 * Undefined when it is not a number, negative, or not finite once converted
 * (1e308 seconds is Infinity ms), so the caller falls through to its next source.
 */
export function delayMs(seconds: unknown): number | undefined {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return undefined;
  const ms = Math.ceil(seconds * 1000);
  return Number.isFinite(ms) ? Math.min(ms, MAX_RETRY_AFTER_MS) : undefined;
}

/** Retry-After as milliseconds: delta-seconds or an HTTP date. Undefined when absent or unreadable. */
export function retryAfterMs(res: Response, now = Date.now()): number | undefined {
  const h = res.headers.get("retry-after");
  if (h === null || h.trim() === "") return undefined;
  if (/^\d+(\.\d+)?$/.test(h.trim())) return delayMs(Number(h));
  const at = Date.parse(h);
  return isNaN(at) ? undefined : Math.min(Math.max(0, at - now), MAX_RETRY_AFTER_MS);
}

/** Channel URLs must be https. Checked before every request; the URL is never quoted. */
export function assertHttps(url: string, label: string): void {
  if (!URL.canParse(url) || new URL(url).protocol !== "https:") {
    throw new PermanentError(`${label} channel URL is not a valid https URL`);
  }
}

/**
 * The response body, bounded, for parsing only: never put it in an error. A
 * read failure is an empty string.
 */
export async function boundedText(res: Response, max = 16 * 1024): Promise<string> {
  const text = await res.text().catch(() => "");
  return text.slice(0, max);
}

/**
 * Slack's documented incoming-webhook error strings. A 4xx whose body is
 * exactly one of these names it in the error code; any other body is ignored.
 */
const SLACK_ERRORS = new Set([
  "invalid_payload",
  "invalid_token",
  "user_not_found",
  "channel_not_found",
  "channel_is_archived",
  "action_prohibited",
  "posting_to_general_channel_denied",
  "too_many_attachments",
  "no_service",
  "no_service_id",
  "no_team",
  "team_disabled",
  "invalid_team",
  "no_text",
]);

/** A known provider error code from the body, or undefined. Used only for Slack. */
async function providerCode(label: string, res: Response): Promise<string | undefined> {
  if (label !== "slack") return undefined;
  const body = (await boundedText(res, 64)).trim();
  return SLACK_ERRORS.has(body) ? body : undefined;
}

/**
 * Classify a non-2xx response for the append-only clients (Slack, webhook).
 * 429: retry later with its Retry-After. 408/425/5xx: retry later. A redirect
 * is refused (the URL must be the final endpoint, and following one could leak
 * the payload elsewhere). Any other 4xx is permanent.
 */
export async function failure(label: string, res: Response): Promise<RetryableError | PermanentError> {
  if (res.status === 429) {
    return new RetryableError(`${label} 429`, retryAfterMs(res) ?? 1000);
  } else if (res.status === 408 || res.status === 425 || res.status >= 500) {
    return new RetryableError(`${label} ${res.status}`, retryAfterMs(res));
  } else if (res.status >= 300 && res.status < 400) {
    return new PermanentError(`${label} ${res.status} redirect refused`, res.status);
  } else {
    const code = await providerCode(label, res);
    return new PermanentError(code ? `${label} ${res.status} ${code}` : `${label} ${res.status}`, res.status);
  }
}

/**
 * POST JSON, waiting out one short 429 in-process (the alerting DiscordClient
 * pattern), and return the 2xx response or throw a classified error.
 */
export async function postJson(
  fetchFn: typeof fetch,
  sleep: Sleep,
  label: string,
  url: string,
  body: unknown,
  /** Or a function of the exact bytes sent, for a signature over them. */
  headers: Record<string, string> | ((body: string) => Record<string, string>) = {},
  opts?: CallOptions,
): Promise<Response> {
  assertHttps(url, label);
  const text = JSON.stringify(body);
  const init = {
    method: "POST",
    headers: { "content-type": "application/json", ...(typeof headers === "function" ? headers(text) : headers) },
    body: text,
  };
  let res = await request(fetchFn, label, url, init, opts);
  if (res.status === 429 && (await waitInline(sleep, retryAfterMs(res) ?? 1000, opts))) {
    res = await request(fetchFn, label, url, init, opts);
  }
  if (res.ok) return res;
  throw await failure(label, res);
}

/**
 * An error as allowlisted text for jobs, letters, logs and alarms. Errors from
 * the clients carry a code built from allowlisted parts; anything else (a
 * state-store or queue failure) is reduced to its class name.
 */
export function errorCode(err: unknown): string {
  if (err instanceof RetryableError || err instanceof PermanentError) {
    return err.code;
  } else if (err instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(err.name)) {
    return `internal ${err.name}`;
  } else {
    return "internal error";
  }
}
