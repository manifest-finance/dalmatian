// The engine's status file, schema 1.
//
// With MONITOR_STATUS_FILE set, the engine rewrites that file every MONITOR_STATUS_INTERVAL_SECS and right after
// each rules activation or rejection, through a temporary file and a rename, so a reader sees a whole file or the
// previous one. Every string in it has URLs redacted to scheme, host and port. The engine promises nothing about
// freshness: readers compare `written_at` with their own clock.
//
//   {
//     "schema": 1,
//     "written_at": "2026-12-03T18:42:53Z", "started_at": "...", "engine_version": "0.9.0",
//     "rules": {
//       "active": { "version": "v7", "activated_at": "..." },
//       "failing": null | { "version": "v8", "error": "...", "attempts": 3,
//                           "first_failed_at": "...", "last_failed_at": "...", "next_retry_at": "..." }
//     },
//     "networks": { "ethereum_mainnet": { "state": "watching" | "not_running", "reason"?: "...",
//                                         "last_block": 123 | null, "last_block_at": "..." | null } },
//     "monitors": [ { "name": "acme: USDC large transfer", "networks": ["ethereum_mainnet"],
//                     "state": "active" | "not_running", "reason"?: "...", "last_match_at": "..." | null } ]
//   }
//
// `monitors` lists the monitors of the active rules version only; `reason` is always present on not_running. The
// parser keeps the fields above and drops anything else, so an engine that adds fields still relays.

export const ENGINE_STATUS_SCHEMA = 1;

export interface FailingRules {
  version: string;
  error: string;
  attempts: number;
  first_failed_at: string;
  last_failed_at: string;
  next_retry_at: string;
}

export interface EngineNetworkStatus {
  state: "watching" | "not_running";
  reason?: string;
  last_block: number | null;
  last_block_at: string | null;
}

export interface EngineMonitorStatus {
  /** The engine name, "<team slug>: <monitor name>" (compiler/names.ts engineName). */
  name: string;
  networks: string[];
  state: "active" | "not_running";
  reason?: string;
  last_match_at: string | null;
}

export interface EngineStatusFile {
  schema: typeof ENGINE_STATUS_SCHEMA;
  written_at: string;
  started_at: string;
  engine_version: string;
  rules: { active: { version: string; activated_at: string }; failing: FailingRules | null };
  networks: Record<string, EngineNetworkStatus>;
  monitors: EngineMonitorStatus[];
}

class Invalid extends Error {}

const obj = (v: unknown, at: string): Record<string, unknown> => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Invalid(`${at} is not an object`);
  return v as Record<string, unknown>;
};
const str = (v: unknown, at: string): string => {
  if (typeof v !== "string") throw new Invalid(`${at} is not a string`);
  return v;
};
// RFC 3339 in UTC or with an offset, as the engine writes them (chrono to_rfc3339): the value is shown to teams, so
// nothing looser than this shape is accepted.
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const time = (v: unknown, at: string): string => {
  const s = str(v, at);
  if (!RFC3339.test(s) || Number.isNaN(Date.parse(s))) throw new Invalid(`${at} is not an RFC 3339 timestamp`);
  return s;
};
const optTime = (v: unknown, at: string): string | null => (v === null || v === undefined ? null : time(v, at));
const count = (v: unknown, at: string): number => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw new Invalid(`${at} is not a whole number`);
  return v;
};

/** Parses and checks a status file, keeping only the schema 1 fields. Throws with the first problem found. */
export function parseEngineStatus(text: string): EngineStatusFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // JSON.parse's message quotes the input around the error; never pass file content on to a log.
    throw new Error("the status file is not JSON");
  }
  try {
    const r = obj(raw, "the status file");
    if (r.schema !== ENGINE_STATUS_SCHEMA) {
      throw new Invalid(`schema is not ${ENGINE_STATUS_SCHEMA}, the only schema this reader knows`);
    }
    const rules = obj(r.rules, "rules");
    const active = obj(rules.active, "rules.active");
    let failing: FailingRules | null = null;
    if (rules.failing !== null && rules.failing !== undefined) {
      const f = obj(rules.failing, "rules.failing");
      failing = {
        version: str(f.version, "rules.failing.version"),
        error: str(f.error, "rules.failing.error"),
        attempts: count(f.attempts, "rules.failing.attempts"),
        first_failed_at: time(f.first_failed_at, "rules.failing.first_failed_at"),
        last_failed_at: time(f.last_failed_at, "rules.failing.last_failed_at"),
        next_retry_at: time(f.next_retry_at, "rules.failing.next_retry_at"),
      };
    }
    const networks: Record<string, EngineNetworkStatus> = {};
    // Field paths in errors name a network by position, never by its key, so no file content reaches a log.
    for (const [i, [name, value]] of Object.entries(obj(r.networks, "networks")).entries()) {
      const at = `networks[${i}]`;
      const n = obj(value, at);
      if (n.state !== "watching" && n.state !== "not_running") throw new Invalid(`${at}.state is unknown`);
      networks[name] = {
        state: n.state,
        ...(n.reason === undefined || n.reason === null ? {} : { reason: str(n.reason, `${at}.reason`) }),
        last_block:
          n.last_block === null || n.last_block === undefined ? null : count(n.last_block, `${at}.last_block`),
        last_block_at: optTime(n.last_block_at, `${at}.last_block_at`),
      };
    }
    if (!Array.isArray(r.monitors)) throw new Invalid("monitors is not an array");
    const monitors = r.monitors.map((value, i): EngineMonitorStatus => {
      const m = obj(value, `monitors[${i}]`);
      if (!Array.isArray(m.networks)) throw new Invalid(`monitors[${i}].networks is not an array`);
      const base = {
        name: str(m.name, `monitors[${i}].name`),
        networks: m.networks.map((n, j) => str(n, `monitors[${i}].networks[${j}]`)),
        last_match_at: optTime(m.last_match_at, `monitors[${i}].last_match_at`),
      };
      if (m.state === "active") return { ...base, state: "active" };
      // The engine never writes a bare not_running; a file that does is not one this reader understands.
      if (m.state === "not_running")
        return { ...base, state: "not_running", reason: str(m.reason, `monitors[${i}].reason`) };
      throw new Invalid(`monitors[${i}].state is unknown`);
    });
    return {
      schema: ENGINE_STATUS_SCHEMA,
      written_at: time(r.written_at, "written_at"),
      started_at: time(r.started_at, "started_at"),
      engine_version: str(r.engine_version, "engine_version"),
      rules: {
        active: {
          version: str(active.version, "rules.active.version"),
          activated_at: time(active.activated_at, "rules.active.activated_at"),
        },
        failing,
      },
      networks,
      monitors,
    };
  } catch (e) {
    if (e instanceof Invalid)
      throw new Error(`the status file does not follow schema ${ENGINE_STATUS_SCHEMA}: ${e.message}`);
    throw e;
  }
}
