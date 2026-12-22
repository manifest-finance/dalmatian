// Reload status: how an engine-side snapshot rejection gets back to the caller.
//
// The compiler leaves out every monitor it can tell is invalid (compile.ts, isolation rule), but the engine
// validates again before it swaps a snapshot in, and a check the compiler does not replicate makes the engine
// reject the whole snapshot. Today the engine only logs that. This file defines the contract for reporting it
// back.
//
// The engine has not implemented these files. What it writes is the status file in src/engine/status-file.ts, whose rules.failing
// carries the refused version and one joined error string; the deployed compiler acts on that instead
// (rejections.ts), attributing only the first error. This contract stays as the target for structured,
// per-monitor errors, which would let every error be attributed in one round.
//
// Contract (engine side). After the reload task evaluates the version named by <dir>/CURRENT, it writes
// <dir>/status/<version>.json atomically (a temporary file in <dir>/status/, then rename), once per version:
//
//   {
//     "version": "v3",
//     "state": "active" | "rejected",
//     "evaluated_at": "2026-12-02T08:00:00Z",
//     "active_version": "v2",            // the version running after this evaluation
//     "errors": [                         // empty when active
//       { "monitor": "acme: USDC large transfer", "message": "..." },   // monitor: engine name, or null
//     ]
//   }
//
// Errors the engine can attribute to one monitor (bad expression, unwatched network, missing trigger or
// script) carry that monitor's engine name ("<team slug>: <monitor name>"); load errors it cannot attribute
// carry null. Until the engine writes these files, readReloadStatus reports "pending" and callers must treat
// acceptance as unconfirmed.
//
// Contract (caller side). For a rejected version the caller:
// 1. attributes each error to a snapshot monitor (attributeErrors) and surfaces it on that team's monitor;
// 2. recompiles with those monitors in CompileOptions.engineRejections, which leaves them out with code
//    "engine_rejected" while every other monitor compiles, and publishes the next version;
// 3. for an error it cannot attribute, keeps the active rules (the engine already does), raises an operations
//    alarm, and reports every team whose changes are in the rejected version as not yet live.

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { Snapshot, SnapshotMonitor } from "./types.js";

export interface EngineError {
  monitor: string | null;
  message: string;
}

export interface EngineStatusFile {
  version: string;
  state: "active" | "rejected";
  evaluated_at: string;
  active_version: string;
  errors: EngineError[];
}

export interface AttributedError extends EngineError {
  /** The snapshot monitor the error belongs to, or null when it cannot be attributed. */
  attributed: SnapshotMonitor | null;
}

export type ReloadStatus =
  | { state: "pending" }
  | { state: "active"; activeVersion: string }
  | { state: "rejected"; activeVersion: string; errors: AttributedError[] };

function isStatusFile(v: unknown, version: string): v is EngineStatusFile {
  if (v === null || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return (
    r.version === version &&
    (r.state === "active" || r.state === "rejected") &&
    typeof r.active_version === "string" &&
    Array.isArray(r.errors) &&
    r.errors.every(
      (e) =>
        e !== null &&
        typeof e === "object" &&
        typeof (e as EngineError).message === "string" &&
        ((e as EngineError).monitor === null || typeof (e as EngineError).monitor === "string"),
    )
  );
}

/**
 * Attributes engine errors to the snapshot's monitors by the error's `monitor` field only. An error with a null
 * `monitor` stays unattributed: its message is diagnostic text that can quote any name, including another
 * team's monitor, so guessing from it could charge one team with another team's failure.
 */
export function attributeErrors(errors: EngineError[], snapshot: Pick<Snapshot, "monitors">): AttributedError[] {
  const byName = new Map(snapshot.monitors.map((m) => [m.engineName.trim().toLowerCase(), m]));
  return errors.map((e) => {
    let attributed: SnapshotMonitor | null = null;
    if (e.monitor !== null) {
      attributed = byName.get(e.monitor.trim().toLowerCase()) ?? null;
    }
    return { ...e, attributed };
  });
}

/** Reads <dir>/status/<version>.json for a published snapshot. */
export function readReloadStatus(dir: string, snapshot: Pick<Snapshot, "version" | "monitors">): ReloadStatus {
  const file = join(dir, "status", `${snapshot.version}.json`);
  if (!existsSync(file) || !lstatSync(file).isFile()) return { state: "pending" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { state: "pending" };
  }
  if (!isStatusFile(parsed, snapshot.version)) {
    throw new Error(`${file} does not follow the reload status contract`);
  }
  if (parsed.state === "active") return { state: "active", activeVersion: parsed.active_version };
  return { state: "rejected", activeVersion: parsed.active_version, errors: attributeErrors(parsed.errors, snapshot) };
}
