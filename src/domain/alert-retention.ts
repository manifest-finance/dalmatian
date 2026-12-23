// How long an alert is kept. Both alert stores and the backfill (scripts/backfill-alert-expiry.ts) use these.

/** Days an alert is kept after its own time (`at`), not after it was recorded. */
export const ALERT_RETENTION_DAYS = 90;
export const ALERT_RETENTION_MS = ALERT_RETENTION_DAYS * 24 * 3600_000;

/** The alerts table's TTL value for an alert at `at`: epoch seconds, rounded up so TTL never deletes one early. */
export function alertExpiresAt(at: string): number {
  const ms = Date.parse(at);
  if (Number.isNaN(ms)) throw new Error("the alert's time is not a date");
  return Math.ceil((ms + ALERT_RETENTION_MS) / 1000);
}

/**
 * The earliest alert time a read at `now` may return, in epoch ms: an alert exactly 90 days old is the last one
 * shown. Every read applies it, because DynamoDB can take days to delete an expired item.
 */
export const oldestKeptAlert = (now: number): number => now - ALERT_RETENTION_MS;

/** The later of two alert times, or null when there is neither. */
export function laterDate(a: string | undefined, b: string | undefined): string | null {
  if (a === undefined || b === undefined) return a ?? b ?? null;
  return Date.parse(b) > Date.parse(a) ? b : a;
}
