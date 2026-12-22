// What a webhook channel's encrypted secret holds: the URL, then "#" and the key its deliveries are signed with. A
// fragment is never sent in a request, so a router from before signing (a rollback, or a deploy in progress) still
// delivers to the right URL, unsigned, and does not send the key. The split is at the last "#", and only before a
// well-formed key, so a URL alone always reads back whole. Channels created before signing hold the URL alone, and
// stay unsigned.
import { createHmac, randomBytes } from "node:crypto";

const SEPARATOR = "#";
const KEY = /^dwk_[\w-]{43}$/;

export interface WebhookSecret {
  url: string;
  signingKey?: string;
}

export const newSigningKey = () => `dwk_${randomBytes(32).toString("base64url")}`;

export const packWebhookSecret = (url: string, signingKey: string) => `${url}${SEPARATOR}${signingKey}`;

export function unpackWebhookSecret(secret: string): WebhookSecret {
  const at = secret.lastIndexOf(SEPARATOR);
  const key = secret.slice(at + 1);
  return at !== -1 && KEY.test(key) ? { url: secret.slice(0, at), signingKey: key } : { url: secret };
}

/**
 * The headers that let a receiver check a delivery: HMAC-SHA256, keyed with the whole signing key as text, over
 * "<timestamp>.<raw body>". The timestamp (Unix seconds) is signed, so a receiver can refuse an old request.
 */
export function signatureHeaders(signingKey: string, body: string, nowMs: number): Record<string, string> {
  const timestamp = String(Math.floor(nowMs / 1000));
  const mac = createHmac("sha256", signingKey).update(`${timestamp}.${body}`).digest("hex");
  return { "x-dalmatian-timestamp": timestamp, "x-dalmatian-signature": `v1=${mac}` };
}
