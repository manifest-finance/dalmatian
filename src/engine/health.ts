// Engine health for GET /v1/teams/{team}/status, from the relayed status files (relay.ts).
//
// Freshness. The engine writes every MONITOR_STATUS_INTERVAL_SECS (30 s by default) and the relay copies once a
// minute, so a healthy record's written_at is at most about 95 s old when read. A record older than the stale
// threshold (default 180 s: one missed relay run or a slow write is tolerated) means the engine or the relay has
// stopped, and nothing in it is reported as current: its networks read `unknown`, and monitor states fall back to
// what the store knows.
//
// Team scoping and disclosure. Network health is shared: it is the same engine for every team. Monitor states are
// looked up by the team's own engine names ("<slug>: <name>", compiler/names.ts), so a team never sees another
// team's monitor. No free text from the file is shown: the engine's reasons and rejection errors carry upstream
// diagnostics, other teams' monitor names and expressions, and anything its URL redaction does not catch. Every
// reason here is written by the API from structured fields (timestamps, block numbers, states, the rules version).
// The one exception is not made here: the compiler tells a team why the engine refused its monitor, from an allowlist
// of the engine's error forms, as that monitor's engine_rejected compile error (compiler/rejections.ts).
import { engineName, nameKey } from "../compiler/names.js";
import { versionNumber, type EngineStatusRecord } from "../store/types.js";
import type { EngineStatusFile } from "./status-file.js";

export const DEFAULT_ENGINE_STALE_SECONDS = 180;

export interface EngineNetworkView {
  name: string;
  state: "watching" | "not_running" | "unknown";
  reason?: string;
  last_block: number | null;
  last_block_at: string | null;
  /** When the engine wrote the status this entry comes from; null when none was relayed. */
  written_at: string | null;
  /** The rules version the engine is running; null when unknown. */
  rules_version: string | null;
}

export interface EngineView {
  /** live: every network's engine status is fresh; stale: one is older than the threshold; unknown: one is missing. */
  state: "live" | "stale" | "unknown";
  stale_after_seconds: number;
  networks: EngineNetworkView[];
}

export interface EngineHealth {
  view: EngineView;
  /** The fresh status per network; monitors on a network that is missing here keep the store's state. */
  live: Map<string, EngineStatusFile>;
}

/** The engine block of the status response, and the fresh files to merge monitor states from. */
export function engineHealth(
  records: ReadonlyMap<string, EngineStatusRecord | null>,
  now: number,
  staleSeconds: number,
): EngineHealth {
  const live = new Map<string, EngineStatusFile>();
  const networks: EngineNetworkView[] = [];
  let missing = false;
  let stale = false;
  for (const [name, record] of records) {
    if (!record) {
      missing = true;
      networks.push({
        name,
        state: "unknown",
        reason: "the engine has not reported its status",
        last_block: null,
        last_block_at: null,
        written_at: null,
        rules_version: null,
      });
      continue;
    }
    const s = record.status;
    const base = { written_at: s.written_at, rules_version: safeVersion(s.rules.active.version) };
    const age = (now - Date.parse(s.written_at)) / 1000;
    if (!(age <= staleSeconds)) {
      stale = true;
      const n = s.networks[name];
      networks.push({
        name,
        state: "unknown",
        reason: `the engine's last status is from ${s.written_at}, more than ${staleSeconds} s ago: the engine or its status relay has stopped`,
        last_block: n?.last_block ?? null,
        last_block_at: n?.last_block_at ?? null,
        ...base,
      });
      continue;
    }
    live.set(name, s);
    const n = s.networks[name];
    if (!n) {
      networks.push({
        name,
        state: "not_running",
        reason: "the engine does not watch this network",
        last_block: null,
        last_block_at: null,
        ...base,
      });
    } else {
      networks.push({
        name,
        state: n.state,
        ...(n.state === "not_running"
          ? {
              reason: n.last_block_at
                ? `the engine reports this network not running: no block processed since block ${n.last_block ?? "?"} at ${n.last_block_at}`
                : `the engine reports this network not running: no block processed since the engine started at ${s.started_at}`,
            }
          : {}),
        last_block: n.last_block,
        last_block_at: n.last_block_at,
        ...base,
      });
    }
  }
  return {
    view: { state: missing ? "unknown" : stale ? "stale" : "live", stale_after_seconds: staleSeconds, networks },
    live,
  };
}

/**
 * Why one of the team's enabled monitors is not running, by the engine's account, or null when the engine says
 * nothing the store does not already know: the network's status is not fresh, or the engine runs the monitor, or
 * the monitor is not in the running rules and no published version is failing (the compiler or the engine's reload
 * poller has not caught up with an apply yet, which takes seconds).
 *
 * Every reason is written here from the file's structured fields; no engine diagnostic text reaches a team. A
 * missing monitor while a version is failing is reported as the two facts the file establishes (the running rules
 * do not have it; the newest version has not loaded), never as one causing the other: the failure can predate the
 * team's change, and the engine's error text cannot be safely attributed.
 */
export function engineMonitorProblem(
  team: string,
  monitor: { name: string; network: string },
  live: ReadonlyMap<string, EngineStatusFile>,
): string | null {
  const s = live.get(monitor.network);
  if (!s) return null;
  const key = nameKey(engineName(team, monitor.name));
  const running = s.monitors.find((m) => nameKey(m.name) === key);
  if (running) {
    if (running.state === "active") return null;
    // The engine marks a monitor not running only for its networks' problems. Say so in our words, naming
    // the network from the store's monitor, not from the file.
    const n = s.networks[monitor.network];
    if (!n) return `the engine reports this monitor not running: it does not watch network ${monitor.network}`;
    if (n.state === "not_running")
      return `the engine reports this monitor not running: network ${monitor.network} is not running`;
    return "the engine reports this monitor not running";
  }
  const failing = s.rules.failing;
  if (!failing) return null;
  const version = safeVersion(s.rules.active.version);
  return `the engine is not running this monitor: the rules ${version ? `version it runs (${version})` : "it runs"} do not include it, and the newest published rules version has failed to load since ${failing.first_failed_at}`;
}

/**
 * Whether the engine, by its fresh status for the network, still runs rules older than `version` (the compiled
 * snapshot version, v<N>). "boot" is older than every version. False when the network's status is not fresh or
 * either version cannot be read: then nothing is claimed.
 */
export function engineBehind(network: string, version: string, live: ReadonlyMap<string, EngineStatusFile>): boolean {
  const s = live.get(network);
  if (!s) return false;
  const want = versionOrder(version);
  const have = s.rules.active.version === "boot" ? 0 : versionOrder(s.rules.active.version);
  return want !== null && have !== null && have < want;
}

const versionOrder = (v: string): number | null => {
  try {
    return versionNumber(v);
  } catch {
    return null;
  }
};

// The compiler names versions v<N> (compiler/compile.ts nextVersion); the engine reports "boot" until it loads one.
const VERSION = /^(v[1-9][0-9]{0,9}|boot)$/;
/** A rules version as the compiler or the engine names them, or null; anything else from the file is not shown. */
export const safeVersion = (v: string): string | null => (VERSION.test(v) ? v : null);
