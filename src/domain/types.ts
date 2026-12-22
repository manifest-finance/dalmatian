// Domain types, matching the Monitor, Check, Alert and Channel schemas in api/openapi.yaml.

export type Severity = "INFO" | "HIGH" | "CRITICAL";
export type ChannelType = "discord" | "slack" | "webhook";

export type Check =
  | { type: "frequency"; window_seconds: number; threshold: number }
  | { type: "rate_limit"; direction: "mint" | "burn"; limit: string; decimals: number; window_seconds: number }
  | { type: "supply_change"; percent: number; window_seconds: number; decimals: number }
  | { type: "oracle_change"; percent: number; window_seconds: number; decimals: number }
  | {
      type: "depeg";
      pool: string;
      token0_decimals: number;
      token1_decimals: number;
      warn_band: [number, number];
      critical_band: [number, number];
      feeds: [string, string];
    }
  | { type: "balance_below"; holder: string; decimals: number; min: string }
  | {
      type: "reserve_below";
      holder: string;
      decimals: number;
      reserve: string;
      reserve_function: string;
      reserve_decimals: number;
      ratio: number;
    }
  | { type: "eoa_approval" };

export type TransactionStatus = "any" | "success" | "failure";

export interface Monitor {
  name: string;
  network: string;
  /** Exactly one of `address` and `addresses` is set. */
  address?: string;
  addresses?: string[];
  /** At least one of `events`, `functions` and `transaction` is set. */
  events?: string[];
  functions?: string[];
  transaction?: { status: TransactionStatus; expression: string | null };
  expression: string | null;
  check?: Check;
  severity: Severity;
  channels: string[];
  enabled: boolean;
  /** Why the monitor exists, one line; every alert from it shows this. */
  reason?: string;
}

export interface Channel {
  name: string;
  type: ChannelType;
}

export interface Alert {
  id: string;
  monitor: string;
  severity: Severity;
  at: string;
  network: string;
  tx_hash: string;
  summary: string;
}

/** A team as the handlers see it. Channel secrets never leave the store layer in this shape. */
export interface Team {
  slug: string;
  name: string;
  plan: string;
  /** Monitor limit; null means unlimited. */
  limit: number | null;
  revision: number;
  monitors: Monitor[];
  channels: Channel[];
  /** Epoch ms; present only while the plan is "unclaimed". */
  claimBy?: number;
  /** Epoch ms; present only while the plan is "unclaimed". */
  deleteAt?: number;
}
