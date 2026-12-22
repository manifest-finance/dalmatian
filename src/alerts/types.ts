// Shapes shared across the alert path.
import { createHash } from "node:crypto";
import type { Alert, ChannelType } from "../domain/types.js";
import type { AlertEnvelope } from "./envelope.js";

export type { ChannelType };

/**
 * One alert as history keeps it: the control plane's `Alert` (the contract's
 * Alert schema) plus `log_index`, which the API does not return but which
 * completes the dedupe identity (absent for a match with no event).
 * DynamoAlertStore stores it as written.
 */
export type HistoryAlert = Alert & { log_index?: number };

/**
 * A channel the monitor names, as the control plane stores it. `secret` is the
 * encrypted webhook URL (src/secrets/cipher.ts); it is decrypted only at
 * delivery, immediately before the request.
 */
export interface DeliveryChannel {
  name: string;
  type: ChannelType;
  secret: string;
}

/**
 * The alert's identity: (team, monitor, tx, log_index). Hex SHA-256, 32 chars.
 * The router dedupes on it, keys delivery progress by it, and uses it as the
 * history id, so a redelivered envelope maps to the same records everywhere.
 * The tx hash is lowercased: the schema admits either case. A match with no
 * event has no log index, so a monitor has one such alert per transaction.
 */
export function alertId(e: Pick<AlertEnvelope, "team_id" | "monitor" | "tx_hash" | "log_index">): string {
  return createHash("sha256")
    .update(JSON.stringify([e.team_id, e.monitor, e.tx_hash.toLowerCase(), e.log_index ?? null]))
    .digest("hex")
    .slice(0, 32);
}

export function toHistoryAlert(e: AlertEnvelope): HistoryAlert {
  return {
    id: alertId(e),
    monitor: e.monitor,
    severity: e.severity,
    at: new Date(e.occurred_at).toISOString(),
    network: e.network,
    tx_hash: e.tx_hash,
    summary: e.summary,
    ...(e.log_index === undefined ? {} : { log_index: e.log_index }),
  };
}

/** Lane and backoff key: one team's channel. Teams never share one. */
export const destinationKey = (team: string, channel: string) => JSON.stringify([team, channel]);
