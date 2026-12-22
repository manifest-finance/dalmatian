// Input and output types of the rule compiler. Monitor, Check and Severity are the control plane's domain
// types (src/domain/types.ts), which mirror the contract schemas in api/openapi.yaml.

import type { Monitor } from "../domain/types.js";

export type { Check, Monitor, Severity } from "../domain/types.js";

/**
 * One team's monitors. `id` is the stable team ID the alert envelope carries; `dalmatian.yaml` only names the
 * slug, so the caller (the control plane's store, or the CLI's `--team-id`) supplies it.
 */
export interface TeamRules {
  slug: string;
  id: string;
  monitors: Monitor[];
  /** The stored revision these monitors are, when they come from the store; recorded with the team's errors. */
  revision?: number;
  /** Epoch ms after which an unclaimed team is no longer compiled; absent once claimed. */
  claimBy?: number;
}

export type CompileErrorCode =
  | "invalid_team"
  | "unclaimed_expired"
  | "invalid_monitor"
  | "invalid_name"
  | "name_collision"
  | "filename_collision"
  | "invalid_address"
  | "invalid_event"
  | "invalid_function"
  | "invalid_expression"
  | "invalid_transaction"
  | "unsupported_network"
  | "unsupported_check"
  | "unsupported_transaction"
  | "engine_rejected";

/**
 * Why one monitor (or, with `monitor: null`, a whole team) cannot be compiled. The control plane surfaces
 * these at plan time; `index` is the monitor's position in the team's list, since names can collide.
 */
export interface CompileError {
  team: string;
  monitor: string | null;
  index: number | null;
  code: CompileErrorCode;
  reason: string;
}

/** A monitor included in a snapshot, so an engine-side rejection can be attributed back to its team. */
export interface SnapshotMonitor {
  team: string;
  teamId: string;
  monitor: string;
  index: number;
  /** The name the engine reports in its errors: "<team slug>: <monitor name>". */
  engineName: string;
  /** Path of the monitor file inside the version directory. */
  file: string;
}

/**
 * An engine rule set for one chain: every monitor that compiled. `files` maps paths relative to the
 * snapshot's version directory (`monitors/…`, `triggers/…`, `triggers/scripts/…`) to their exact contents.
 * `previousVersion` is the version it was compiled against; publishing refuses if CURRENT has moved since.
 */
export interface Snapshot {
  version: string;
  previousVersion: string | null;
  chain: string;
  files: Record<string, string>;
  monitors: SnapshotMonitor[];
}

/**
 * Always a snapshot of everything that compiled, plus why anything was left out (see the isolation rule in
 * compile.ts). An empty `errors` means every input monitor for the chain is in the snapshot.
 */
export interface CompileResult {
  snapshot: Snapshot;
  errors: CompileError[];
}
