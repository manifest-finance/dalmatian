// The engine status relay's Lambda entry point (infra/status.tf, module "status_relay"). Bundled to
// dist/status-relay/index.mjs by scripts/build.ts.
//
// Once a minute (an EventBridge schedule) it reads the status file the engine writes on EFS
// (MONITOR_STATUS_FILE, src/engine/status-file.ts), checks it, and copies it into the teams table as the
// network's engine item (store/dynamo.ts), where GET /v1/teams/{team}/status reads it. The API itself
// stays out of the VPC.
//
// The relay judges nothing: it copies the file as the engine wrote it, `written_at` included, and the API
// compares that with its own clock. So a stopped engine and a stopped relay look the same to a reader: a
// status that stops getting newer.
//
//   no file yet         logged, nothing written (the engine has not written one since the volume was made)
//   too large or bad    throws: the function's Errors metric counts it, and the stored status goes stale
//   good                one PutItem replacing the network's engine item
//
// Each good run also records three gauges for the network, which the engine-stalled and
// engine-network-not-watching alarms read: seconds since the engine's last block, seconds since it wrote the
// file, and whether the network is being watched. A run that relays nothing records none, so a missing or
// unreadable file reads as missing data, which those alarms treat as breaching.
//
// Wiring, from the environment infra/status.tf sets:
//   LOOKOUT_TEAMS_TABLE   the teams table
//   LOOKOUT_STATUS_FILE   the status file, as mounted read-only at /mnt/status
//   LOOKOUT_NETWORK       the network whose engine writes it
import { readFile } from "node:fs/promises";
import { jsonLogger, type Logger } from "../log.js";
import { gaugeFromEnv, noGauge, type Gauge } from "../metrics.js";
import { DynamoEngineStatusStore, documentClient } from "../store/dynamo.js";
import type { EngineStatusStore } from "../store/types.js";
import { safeVersion } from "./health.js";
import { parseEngineStatus, type EngineStatusFile } from "./status-file.js";

/**
 * The largest file the relay copies. The item holds the file once, re-serialized without its indentation, and must
 * stay inside DynamoDB's 400 KB; the engine's file is pretty-printed, so this leaves room. At ~250 bytes a monitor
 * that is well over a thousand monitors, far past what one staging engine runs.
 */
export const MAX_STATUS_FILE_BYTES = 350 * 1024;

export interface RelayDeps {
  file: string;
  network: string;
  store: Pick<EngineStatusStore, "put">;
  logger?: Logger;
  now?: () => number;
  /** The file's contents, or null when it does not exist. */
  read?: (path: string) => Promise<Buffer | null>;
  gauge?: Gauge;
}

export type RelayResult = { relayed: false; reason: "missing" } | { relayed: true; written_at: string };

const readIfExists = async (path: string): Promise<Buffer | null> => {
  try {
    return await readFile(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
};

export function createRelayHandler(deps: RelayDeps): () => Promise<RelayResult> {
  const log = deps.logger ?? jsonLogger;
  const now = deps.now ?? Date.now;
  const read = deps.read ?? readIfExists;
  const gauge = deps.gauge ?? noGauge;

  return async () => {
    const body = await read(deps.file);
    if (body === null) {
      log.info("no engine status file yet; nothing relayed", { network: deps.network, file: deps.file });
      return { relayed: false, reason: "missing" };
    }
    if (body.length > MAX_STATUS_FILE_BYTES) {
      throw new Error(`${deps.file} is ${body.length} bytes; the relay copies at most ${MAX_STATUS_FILE_BYTES}`);
    }
    // The file's own errors name only the field; never log its contents, though the engine redacts URLs.
    const status = parseEngineStatus(body.toString("utf8"));
    await deps.store.put({ network: deps.network, relayedAt: now(), status });
    recordGauges(gauge, deps.network, status, now());
    log.info("engine status relayed", {
      network: deps.network,
      written_at: status.written_at,
      rules_version: safeVersion(status.rules.active.version),
      // Whether a version is failing, not which: the version is the engine's copy of CURRENT, which can hold anything.
      rules_failing: status.rules.failing !== null,
      monitors: status.monitors.length,
    });
    return { relayed: true, written_at: status.written_at };
  };
}

const ageSeconds = (at: string | null | undefined, nowMs: number): number | null => {
  const t = at ? Date.parse(at) : NaN;
  return Number.isNaN(t) ? null : Math.max(0, Math.round((nowMs - t) / 1000));
};

/** The network's freshness gauges from a parsed status file. A value the file does not give is not recorded. */
export function recordGauges(gauge: Gauge, network: string, status: EngineStatusFile, nowMs: number): void {
  const dims = { Network: network };
  const net = status.networks[network];
  const lastBlock = ageSeconds(net?.last_block_at, nowMs);
  if (lastBlock !== null) gauge("EngineLastBlockAgeSeconds", dims, lastBlock, "Seconds");
  const written = ageSeconds(status.written_at, nowMs);
  if (written !== null) gauge("EngineStatusAgeSeconds", dims, written, "Seconds");
  gauge("EngineNetworkWatching", dims, net?.state === "watching" ? 1 : 0, "None");
}

/** The deployed configuration (infra/status.tf): all three are required. */
export function relayConfig(env: Record<string, string | undefined>) {
  const missing = ["LOOKOUT_TEAMS_TABLE", "LOOKOUT_STATUS_FILE", "LOOKOUT_NETWORK"].filter((k) => !env[k]);
  if (missing.length) throw new Error(`missing configuration: ${missing.join(", ")}`);
  return { table: env.LOOKOUT_TEAMS_TABLE!, file: env.LOOKOUT_STATUS_FILE!, network: env.LOOKOUT_NETWORK! };
}

let relay: (() => Promise<RelayResult>) | undefined;

export async function handler(): Promise<RelayResult> {
  if (!relay) {
    const c = relayConfig(process.env);
    relay = createRelayHandler({
      file: c.file,
      network: c.network,
      store: new DynamoEngineStatusStore(documentClient(), c.table),
      gauge: gaugeFromEnv(process.env),
    });
  }
  return relay();
}
