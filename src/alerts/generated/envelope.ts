/* Generated from schema/lookout.alert.v1.json by scripts/gen-alert-types.ts. Do not edit. */

export interface LookoutAlertEnvelope {
  schema: "lookout.alert.v1";
  kind: "alert" | "heartbeat";
  /**
   * The emitter, such as engine.ethereum-mainnet. Heartbeats are matched to dead-man entries by source and network.
   */
  source: string;
  network: string;
  occurred_at: string;
  /**
   * The team slug the monitor belongs to.
   */
  team_id?: string;
  monitor?: string;
  tx_hash?: string;
  /**
   * The matched event's log index. Absent when the match has no event: a function call, or the transaction alone.
   */
  log_index?: number;
  block_number?: number;
  /**
   * The monitor's severity, passed through as a label. The rule compiler normalises engine vocabularies to these.
   */
  severity?: "INFO" | "HIGH" | "CRITICAL";
  summary?: string;
  /**
   * Why the monitor exists, as the team wrote it. Absent when the monitor has none.
   */
  reason?: string;
  /**
   * @maxItems 20
   */
  fields?: {
    name: string;
    value: string;
  }[];
  /**
   * A stateful check reporting that its condition cleared. Absent or false for an ordinary firing.
   */
  resolved?: boolean;
}

export type EnvelopeKind = LookoutAlertEnvelope["kind"];
export type Severity = NonNullable<LookoutAlertEnvelope["severity"]>;
