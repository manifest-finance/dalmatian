// Alert history: written by the router before any delivery, read by the control
// plane's `status` and `alerts`. The router writes through the control plane's
// own AlertStore (src/store): MemoryAlertStore for tests and local runs,
// DynamoAlertStore (alerts table: team + time, GSI by-monitor) when deployed.
// Both make `record` idempotent, and the router's alert ids derive from
// (team, monitor, tx, log_index), so a retried record never writes twice.
import type { AlertStore } from "../store/types.js";

export type AlertHistory = Pick<AlertStore, "record" | "recordLastAlert">;
