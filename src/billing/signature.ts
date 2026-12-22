// Stripe webhook signature verification, with node:crypto and no SDK. Stripe signs each
// delivery with the endpoint's secret: the Stripe-Signature header carries `t=<unix seconds>` and one or more
// `v1=<hex HMAC-SHA256 of "<t>.<raw body>">` values (more than one while a secret is being rolled). The body must be
// the exact bytes Stripe sent, so the route hands this the raw body, never a re-serialised parse.
// https://docs.stripe.com/webhooks.md#verify-manually
import { createHmac, timingSafeEqual } from "node:crypto";

/** Stripe's library default: a delivery more than five minutes from its signing time is refused. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export type SignatureFailure = "missing_header" | "malformed_header" | "no_v1" | "stale_timestamp" | "mismatch";

export type SignatureResult = { ok: true; timestamp: number } | { ok: false; reason: SignatureFailure };

/**
 * Checks `header` (Stripe-Signature) against `rawBody` under `secret`. Every `v1` value is compared in constant time;
 * one match is enough. A timestamp further than the tolerance from `nowSeconds`, in either direction, is refused,
 * so a captured delivery cannot be replayed later. Other schemes (`v0`) are ignored.
 */
export function verifyStripeSignature(
  rawBody: Buffer,
  header: string | undefined,
  secret: string,
  nowSeconds: number,
  toleranceSeconds = SIGNATURE_TOLERANCE_SECONDS,
): SignatureResult {
  if (!header) return { ok: false, reason: "missing_header" };
  let timestamp: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) return { ok: false, reason: "malformed_header" };
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t") {
      if (timestamp !== null || !/^\d{1,12}$/.test(value)) return { ok: false, reason: "malformed_header" };
      timestamp = Number(value);
    } else if (key === "v1") {
      v1.push(value);
    }
  }
  if (timestamp === null) return { ok: false, reason: "malformed_header" };
  if (v1.length === 0) return { ok: false, reason: "no_v1" };
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return { ok: false, reason: "stale_timestamp" };

  const expected = createHmac("sha256", secret).update(`${timestamp}.`, "utf8").update(rawBody).digest();
  // Compare every candidate, so the time taken does not depend on which one matches.
  let match = false;
  for (const sig of v1) {
    if (!/^[0-9a-f]{64}$/i.test(sig)) continue;
    if (timingSafeEqual(expected, Buffer.from(sig, "hex"))) match = true;
  }
  return match ? { ok: true, timestamp } : { ok: false, reason: "mismatch" };
}

/** The Stripe-Signature header Stripe would send for `rawBody` at `timestamp`; for tests and local tooling. */
export function stripeSignatureHeader(rawBody: Buffer | string, secret: string, timestamp: number): string {
  const sig = createHmac("sha256", secret)
    .update(`${timestamp}.`, "utf8")
    .update(typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody)
    .digest("hex");
  return `t=${timestamp},v1=${sig}`;
}
