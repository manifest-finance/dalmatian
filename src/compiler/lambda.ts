// The rule compiler's Lambda entry point (infra/lambda.tf, module "compiler"), behind the apply
// queue (src/apply-queue.ts). Bundled to dist/compiler/index.mjs by scripts/build.ts, with the
// notify script beside it at dist/compiler/scripts/, where bundledNotifyScript() reads it.
//
// A message is only a trigger: each batch reads every team's monitors from the store, compiles
// them for this function's network and publishes one snapshot into the engine's reload
// directory on EFS. Messages for another network are acknowledged without work (another
// network's compiler owns them), and a malformed message is dropped with an error log, since
// it can never become valid. If the read, compile or publish throws, every message for this
// network fails, so SQS retries them and, after maxReceiveCount, parks them in the DLQ.
//
// Monitors the compiler leaves out (compile.ts, isolation rule) are logged with their reasons;
// the rest are still published. After the publish, each team's compile record (its errors, none
// when clean, and when it compiled) is written (the compile items in the teams table,
// store/dynamo.ts) so the team's `status` reports those monitors as not running instead of
// active, and a revision with no record yet as pending; a failed write fails the batch like a
// failed publish. The
// control plane refuses a plan whose team has errors, and a newcomer whose function
// declarations clash with another team's, so these are normally only engine-side facts the plan
// could not know, or a cross-team conflict between monitors stored before apply kept its index of
// declarations. For those, the compiler keeps the function declarations the published snapshot
// already holds.
//
// Engine rejections (rejections.ts). Every run also reads the engine's relayed status. When the engine
// refuses the version CURRENT names for a monitor it can attribute, the compiler remembers that monitor and leaves
// it out (engine_rejected, so its team's status says why), and the next version activates for everyone else. The
// engine retries a refused version but nothing would recompile it, so an EventBridge schedule also invokes this
// function every minute (infra/lambda.tf); a scheduled run publishes only when what it would publish differs from CURRENT.
import type { SQSBatchResponse, SQSEvent, SQSRecord } from "aws-lambda";
import { ScanCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { parseApplyMessage, type ApplyMessage } from "../apply-queue.js";
import { jsonLogger, type Logger } from "../log.js";
import { gaugeFromEnv, noGauge, type Gauge } from "../metrics.js";
import { DEFAULT_ENGINE_STALE_SECONDS } from "../engine/health.js";
import {
  DynamoCompileStatusStore,
  DynamoEngineStatusStore,
  DynamoRejectionStore,
  documentClient,
} from "../store/dynamo.js";
import {
  cappedStatus,
  versionNumber,
  type CompileStatus,
  type CompileStatusStore,
  type EngineStatusStore,
} from "../store/types.js";
import { compile } from "./compile.js";
import { stopUnclaimed } from "./unclaimed.js";
import { liveFunctions } from "./declarations.js";
import { publishSnapshot, readCurrentVersion, readPublishedMonitors } from "./publish.js";
import {
  ATTRIBUTION_FAILED,
  attribute,
  carryForward,
  rejectionEvidence,
  rejectionReason,
  type EngineRejection,
  type RejectionStore,
} from "./rejections.js";
import type { CompileError, Monitor, TeamRules } from "./types.js";

export interface TeamRulesSource {
  /** Every team's monitors, as the compiler takes them. */
  teamRules(): Promise<TeamRules[]>;
}

/**
 * A team item from the teams table (src/store/dynamo.ts) as compiler input. Team items carry no
 * separate ID today, and the alert path keys teams by slug (the router looks channels up and
 * records history by the envelope's team_id), so the slug is the ID unless an item has its own.
 */
export function toTeamRules(item: Record<string, unknown>): TeamRules {
  const slug = item.slug as string;
  const id = typeof item.id === "string" && item.id !== "" ? item.id : slug;
  let monitors: Monitor[];
  try {
    monitors = JSON.parse(String(item.monitors ?? "[]")) as Monitor[];
  } catch {
    // Not a list: compile() leaves the team out with an invalid_team error instead of failing everyone.
    monitors = null as unknown as Monitor[];
  }
  return {
    slug,
    id,
    monitors,
    ...(typeof item.revision === "number" ? { revision: item.revision } : {}),
    ...(typeof item.claim_by === "number" ? { claimBy: item.claim_by } : {}),
  };
}

/**
 * The format of the compile statuses this compiler writes. 2: every compiled team gets a record with `compiledAt`,
 * clean or not (1, unrecorded: only teams with errors). A scheduled run rewrites CURRENT's statuses when they were
 * written in an older format, so `status` can tell a clean compile from none within a minute of a deploy.
 */
export const COMPILE_STATUS_FORMAT = 2;

/**
 * Each team's compile record as the store records them: every team the compile read, with its errors (none when
 * the compiler left nothing out) and when it compiled. A team with no readable slug or revision has no status to
 * show them on, so its errors are only logged.
 */
export function compileStatuses(
  teams: readonly TeamRules[],
  errors: readonly CompileError[],
  version: string,
  compiledAt: string,
): Map<string, CompileStatus> {
  const out = new Map<string, CompileStatus>();
  for (const t of teams) {
    if (typeof t.slug !== "string" || typeof t.revision !== "number") continue;
    const mine = errors.filter((e) => e.team === t.slug);
    out.set(t.slug, {
      version,
      revision: t.revision,
      errors: mine.map((e) => ({ monitor: e.monitor, reason: e.reason })),
      compiledAt,
    });
  }
  return out;
}

/** Whether version `a` is not after `b`; an unreadable version counts as after. */
function notLater(a: string, b: string): boolean {
  try {
    return versionNumber(a) <= versionNumber(b);
  } catch {
    return false;
  }
}

/** Whether two records hold the same compile result: the same errors, left-out monitors and team-wide flag, as stored. */
function sameResult(a: CompileStatus, b: CompileStatus): boolean {
  const x = cappedStatus(a);
  const y = cappedStatus(b);
  return (
    JSON.stringify(x.errors) === JSON.stringify(y.errors) &&
    JSON.stringify(x.omitted ?? []) === JSON.stringify(y.omitted ?? []) &&
    (x.teamWide === true) === (y.teamWide === true)
  );
}

/**
 * Each team's record as written: a team whose previous record on the network has the same revision and the same
 * compile result keeps that record's `version` and `compiledAt`, so another team's apply does not show its monitors
 * as pending while the engine still runs them in the older version. `compiledAt` then means when this revision first
 * compiled with this result. A new revision, a changed result (an engine rejection, say), a previous record with no
 * `compiledAt` (an older format) or one from a later version gets the new version and time.
 */
export function carryForwardStatuses(
  next: ReadonlyMap<string, CompileStatus>,
  previous: ReadonlyMap<string, CompileStatus | null>,
): Map<string, CompileStatus> {
  const out = new Map<string, CompileStatus>();
  for (const [team, status] of next) {
    const before = previous.get(team);
    const keep =
      before != null &&
      before.compiledAt !== undefined &&
      before.revision === status.revision &&
      notLater(before.version, status.version) &&
      sameResult(before, status);
    out.set(team, keep ? { ...status, version: before.version, compiledAt: before.compiledAt } : status);
  }
  return out;
}

/** The deployed source: a consistent scan of the team items (sk = TEAM) in the teams table. */
export class DynamoTeamRulesSource implements TeamRulesSource {
  constructor(
    private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly table: string,
  ) {}

  async teamRules(): Promise<TeamRules[]> {
    const items: Record<string, unknown>[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const out = await this.db.send(
        new ScanCommand({
          TableName: this.table,
          FilterExpression: "sk = :team",
          ExpressionAttributeValues: { ":team": "TEAM" },
          ConsistentRead: true,
          ExclusiveStartKey: start,
        }),
      );
      items.push(...((out.Items ?? []) as Record<string, unknown>[]));
      start = out.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (start);
    return items.map(toTeamRules).sort((a, b) => a.slug.localeCompare(b.slug));
  }
}

export interface CompilerDeps {
  source: TeamRulesSource;
  /** This network's reload directory, as both the compiler and the engine see it (the same EFS path). */
  snapshotDir: string;
  network: string;
  /** Where each team's compile errors are recorded for its `status`; read first to carry unchanged records forward. */
  statuses: Pick<CompileStatusStore, "get" | "replace">;
  /** The engine's relayed status, read for its rejections of the version CURRENT names. */
  engineStatus: Pick<EngineStatusStore, "get">;
  /** The engine rejections the compiler remembers (rejections.ts). */
  rejections: RejectionStore;
  /** How old the relayed status may be and still count as evidence; the API's threshold. */
  engineStaleSeconds?: number;
  now?: () => number;
  logger: Logger;
  /** Usage gauges: teams and monitors, recorded on every run. */
  gauge?: Gauge;
}

/** What a scheduled check did: nothing, or published a version that leaves out what the engine rejected. */
export type CheckResult = { published: false; why: string } | { published: true; version: string };

/** Whether a snapshot runs exactly the engine names of the published monitor files (`readPublishedMonitors`). */
function sameMonitors(monitors: readonly { engineName: string }[], published: Readonly<Record<string, string>>) {
  const names = Object.values(published).map((text) => {
    try {
      const n = (JSON.parse(text) as { name?: unknown }).name;
      return typeof n === "string" ? n : null;
    } catch {
      return null;
    }
  });
  const want = monitors.map((m) => m.engineName).sort();
  const have = names.filter((n): n is string => n !== null).sort();
  return names.every((n) => n !== null) && want.length === have.length && want.every((n, i) => n === have[i]);
}

/** The engine refused the monitor (rejections.ts), as opposed to the compiler finding a fault in what is stored. */
const isEngineRejection = (e: CompileError): boolean => e.code === "engine_rejected";

/**
 * Usage gauges, from the scan every run already makes: all teams, teams with at least one monitor, the monitors in
 * this network's snapshot, and the monitors that should be in it and are not. Team-free by design.
 *
 * An alarm watches each of the last two (infra/alarms.tf, monitors_left_out). They are apart so that a monitor the
 * engine refused, which its team has to change, never hides a stored monitor the compiler cannot use, which apply
 * should have refused. Both count monitors, not errors: a monitor with several errors counts once, and so does a team
 * left out whole. Paused monitors are not counted. `errors` are compile()'s own: teams stopped on purpose
 * (unclaimed.ts) are not faults and stay stored for 16 days, so the caller leaves them out.
 */
export function recordUsage(
  gauge: Gauge,
  network: string,
  teams: readonly TeamRules[],
  compiled: number,
  errors: readonly CompileError[],
): void {
  const paused = (e: CompileError) =>
    e.index !== null && teams.find((t) => t.slug === e.team)?.monitors?.[e.index]?.enabled === false;
  const monitorsIn = (some: readonly CompileError[]) =>
    new Set(some.filter((e) => !paused(e)).map((e) => JSON.stringify([e.team, e.index]))).size;
  gauge("Teams", {}, teams.length, "Count");
  gauge(
    "TeamsWithMonitors",
    {},
    teams.filter((t) => Array.isArray(t.monitors) && t.monitors.length > 0).length,
    "Count",
  );
  gauge("MonitorsEnabled", { Network: network }, compiled, "Count");
  gauge("MonitorsExcluded", { Network: network }, monitorsIn(errors.filter((e) => !isEngineRejection(e))), "Count");
  gauge("MonitorsEngineRejected", { Network: network }, monitorsIn(errors.filter(isEngineRejection)), "Count");
}

/** A scheduled event older than this is skipped: the next minute's check supersedes it. */
export const MAX_SCHEDULE_AGE_MS = 90_000;

/** An EventBridge schedule's event (infra/lambda.tf, compiler_rejections), as opposed to an SQS batch. */
const isSqs = (event: unknown): event is SQSEvent =>
  event !== null && typeof event === "object" && Array.isArray((event as SQSEvent).Records);

export function createCompilerHandler(deps: CompilerDeps) {
  const log = deps.logger;
  const now = deps.now ?? Date.now;
  const staleSeconds = deps.engineStaleSeconds ?? DEFAULT_ENGINE_STALE_SECONDS;
  const gauge = deps.gauge ?? noGauge;

  /**
   * One compile and publish. An apply always publishes. A scheduled check reconciles instead: it publishes only when
   * the snapshot it would publish runs a different set of monitors than CURRENT (a new or lapsed engine rejection, or
   * an earlier publish that failed or lost a race), and otherwise only rewrites the compile statuses if the last
   * publish could not record them. An idle schedule never moves CURRENT.
   */
  async function run(trigger: "apply" | "schedule", triggers: Pick<ApplyMessage, "team" | "revision">[]) {
    // The base is read before the team rules it is compared with. The publish succeeds only while CURRENT still
    // names this base (publish.ts), and the remembered state is written only at the revision read here, so a run
    // that read the teams before a concurrent run published can never publish or record over that run's result.
    // Read the other way round, a check paused after its team scan would take an apply's newer version as its base
    // and publish the older rules over it.
    const state = await deps.rejections.get(deps.network);
    const previousVersion = readCurrentVersion(deps.snapshotDir);
    const current = previousVersion ? readPublishedMonitors(deps.snapshotDir, previousVersion) : {};
    const teams = await deps.source.teamRules();
    // Unclaimed teams past their window compile with no monitors; the gauges, fences and rejection bookkeeping keep the teams as read.
    const stopped = stopUnclaimed(teams, now());
    // Every network a monitor names counts as configured: monitors on other chains belong to
    // their own compiler's snapshot. The control plane already refused unsupported networks.
    const networks = teams.flatMap((t) => (Array.isArray(t.monitors) ? t.monitors.map((m) => m?.network) : []));
    const configuredChains = [
      ...new Set([deps.network, ...networks.filter((n): n is string => typeof n === "string")]),
    ];
    const options = {
      configuredChains,
      previousVersion,
      scriptRoot: deps.snapshotDir,
      liveFunctions: liveFunctions(current),
    };
    // Every team this run compiled: each gets its record or a cleared marker, fenced by version (CompileFence).
    const fence = (version: string) => ({
      version,
      teams: new Map(
        teams
          .filter((t) => typeof t.slug === "string")
          .map((t) => [t.slug, typeof t.revision === "number" ? t.revision : 0] as const),
      ),
    });
    // The records to write for `version`, each unchanged team keeping its previous record's version and time.
    const statusesFor = async (errors: readonly CompileError[], version: string, compiledAt: string) => {
      const next = compileStatuses(teams, errors, version, compiledAt);
      const previous = new Map(
        await Promise.all(
          [...next.keys()].map(async (team) => [team, await deps.statuses.get(team, deps.network)] as const),
        ),
      );
      return carryForwardStatuses(next, previous);
    };
    const asCompileInput = (rs: readonly EngineRejection[]) =>
      rs.map((r) => ({ team: r.team, monitor: r.monitor, reason: rejectionReason(r) }));

    // Rejections: what is remembered and still holds, plus what fresh evidence about CURRENT adds.
    const status = (await deps.engineStatus.get(deps.network))?.status ?? null;
    const evidence = rejectionEvidence(status, previousVersion, now(), staleSeconds);
    const fresh = evidence.usable || (evidence.why !== "no_status" && evidence.why !== "stale");
    const { kept, dropped } = carryForward(
      state.rejections,
      teams,
      deps.network,
      fresh && status ? status.engine_version : null,
    );
    let result = compile(stopped.teams, deps.network, { ...options, engineRejections: asCompileInput(kept) });
    let added: EngineRejection[] = [];
    if (evidence.usable) {
      const found = attribute(
        evidence,
        readPublishedMonitors(deps.snapshotDir, evidence.failing.version),
        result.snapshot,
        teams,
        kept.length,
      );
      added = found.added;
      if (found.unattributed) {
        // Nothing from the error text: it is tenant-controlled and may quote other teams' monitors.
        log.error(ATTRIBUTION_FAILED, {
          network: deps.network,
          version: evidence.failing.version,
          attempts: evidence.failing.attempts,
          first_failed_at: evidence.failing.first_failed_at,
          remembered: kept.length,
        });
      }
      if (found.changed.length) {
        log.info("engine rejected a monitor that has changed since; the engine will evaluate the change", {
          network: deps.network,
          version: evidence.failing.version,
          monitors: found.changed.length,
        });
      }
    }
    const changed = added.length > 0 || dropped.length > 0;
    const remembered = [...kept, ...added];
    if (added.length) {
      result = compile(stopped.teams, deps.network, { ...options, engineRejections: asCompileInput(remembered) });
    }
    const { snapshot } = result;
    const errors = [...result.errors, ...stopped.errors];
    recordUsage(gauge, deps.network, teams, snapshot.monitors.length, result.errors);

    const compiledAt = new Date(now()).toISOString();
    if (trigger === "schedule" && !changed && sameMonitors(snapshot.monitors, current)) {
      if (
        previousVersion === null ||
        (state.statusVersion === previousVersion && state.statusFormat === COMPILE_STATUS_FORMAT)
      ) {
        return { published: false, why: evidence.usable ? "nothing attributable" : evidence.why } as CheckResult;
      }
      // CURRENT is right but its compile statuses were never confirmed written, or were written in an older format:
      // write them for CURRENT.
      await deps.statuses.replace(
        deps.network,
        await statusesFor(errors, previousVersion, compiledAt),
        fence(previousVersion),
      );
      await deps.rejections.put(
        deps.network,
        { rejections: remembered, statusVersion: previousVersion, statusFormat: COMPILE_STATUS_FORMAT },
        state.rev,
      );
      log.info("compile statuses repaired", { network: deps.network, version: previousVersion });
      return { published: false, why: "statuses repaired" } as CheckResult;
    }

    // Remembered before the publish, conditional on the revision read: a run that loses to a concurrent one fails and
    // is retried, never overwrites it. If the publish then fails, the evidence (the engine refusing that definition)
    // still holds, and the next scheduled run sees CURRENT still running the monitor and publishes again.
    let rev = state.rev;
    if (changed) {
      rev = await deps.rejections.put(
        deps.network,
        { rejections: remembered, statusVersion: state.statusVersion, statusFormat: state.statusFormat },
        rev,
      );
      log.info("engine rejections updated", {
        network: deps.network,
        rejected_version: evidence.usable ? evidence.failing.version : null,
        added: added.map((r) => ({ team: r.team, monitor: r.monitor })),
        dropped: dropped.map((d) => ({ team: d.rejection.team, monitor: d.rejection.monitor, why: d.why })),
        remembered: remembered.length,
      });
    }
    if (errors.length) {
      // The compiler's own errors first, then engine rejections, then stopped teams, so the cap never cuts a fault
      // for the sake of the other two.
      const ordered = [...result.errors]
        .sort((a, b) => Number(isEngineRejection(a)) - Number(isEngineRejection(b)))
        .concat(stopped.errors);
      log.error("monitors left out of the snapshot", { version: snapshot.version, errors: ordered.slice(0, 50) });
    }
    const target = publishSnapshot(deps.snapshotDir, snapshot);
    // Fenced by version: a slower run that published an older version cannot overwrite these afterwards.
    await deps.statuses.replace(
      deps.network,
      await statusesFor(errors, snapshot.version, compiledAt),
      fence(snapshot.version),
    );
    await deps.rejections.put(
      deps.network,
      { rejections: remembered, statusVersion: snapshot.version, statusFormat: COMPILE_STATUS_FORMAT },
      rev,
    );
    log.info("snapshot published", {
      network: deps.network,
      trigger,
      version: snapshot.version,
      previous: previousVersion,
      target,
      monitors: snapshot.monitors.length,
      errors: errors.length,
      teams: teams.length,
      triggers,
    });
    return { published: true, version: snapshot.version } as CheckResult;
  }

  async function onApply(event: SQSEvent): Promise<SQSBatchResponse> {
    const mine: SQSRecord[] = [];
    const triggers: Pick<ApplyMessage, "team" | "revision">[] = [];
    for (const record of event.Records) {
      const parsed = parseApplyMessage(record.body);
      if (!parsed.ok) {
        log.error("malformed apply message dropped", { messageId: record.messageId, error: parsed.error });
      } else if (parsed.message.network !== deps.network) {
        log.info("apply message for another network skipped", {
          messageId: record.messageId,
          network: parsed.message.network,
        });
      } else {
        mine.push(record);
        triggers.push({ team: parsed.message.team, revision: parsed.message.revision });
      }
    }
    if (!mine.length) return { batchItemFailures: [] };

    try {
      await run("apply", triggers);
      return { batchItemFailures: [] };
    } catch (e) {
      log.error("compile failed; the apply messages will be retried", {
        network: deps.network,
        triggers,
        error: (e as Error)?.message ?? String(e),
      });
      return { batchItemFailures: mine.map((r) => ({ itemIdentifier: r.messageId })) };
    }
  }

  function handle(event: SQSEvent): Promise<SQSBatchResponse>;
  function handle(event: unknown): Promise<SQSBatchResponse | CheckResult>;
  async function handle(event: unknown): Promise<SQSBatchResponse | CheckResult> {
    if (isSqs(event)) return onApply(event);
    // A scheduled check. A failure throws, so the function's Errors metric (and its alarm) counts it, and the next
    // minute's check tries again. Lambda's own async retries are off (infra/lambda.tf); an event that still arrives
    // late (throttling queues it) is skipped, since a newer check has run or will.
    const time = (event as { time?: unknown } | null)?.time;
    const at = typeof time === "string" ? Date.parse(time) : NaN;
    if (!Number.isNaN(at) && now() - at > MAX_SCHEDULE_AGE_MS) {
      log.info("late scheduled check skipped", { network: deps.network, time });
      return { published: false, why: "late" };
    }
    return run("schedule", []);
  }
  return handle;
}

/**
 * The deployed configuration (infra/lambda.tf): the first three are required; LOOKOUT_ENGINE_STALE_SECONDS is the
 * API's threshold, DEFAULT_ENGINE_STALE_SECONDS when unset.
 */
export function compilerConfig(env: Record<string, string | undefined>) {
  const missing = ["LOOKOUT_TEAMS_TABLE", "LOOKOUT_SNAPSHOT_DIR", "LOOKOUT_NETWORK"].filter((k) => !env[k]);
  if (missing.length) throw new Error(`missing configuration: ${missing.join(", ")}`);
  const stale = Number(env.LOOKOUT_ENGINE_STALE_SECONDS || DEFAULT_ENGINE_STALE_SECONDS);
  if (!Number.isSafeInteger(stale) || stale <= 0)
    throw new Error("LOOKOUT_ENGINE_STALE_SECONDS must be a positive integer");
  return {
    table: env.LOOKOUT_TEAMS_TABLE!,
    snapshotDir: env.LOOKOUT_SNAPSHOT_DIR!,
    network: env.LOOKOUT_NETWORK!,
    engineStaleSeconds: stale,
  };
}

let compiled: ReturnType<typeof createCompilerHandler> | undefined;

export async function handler(event: unknown): Promise<SQSBatchResponse | CheckResult> {
  if (!compiled) {
    const c = compilerConfig(process.env);
    const db = documentClient();
    compiled = createCompilerHandler({
      source: new DynamoTeamRulesSource(db, c.table),
      statuses: new DynamoCompileStatusStore(db, c.table),
      engineStatus: new DynamoEngineStatusStore(db, c.table),
      rejections: new DynamoRejectionStore(db, c.table),
      snapshotDir: c.snapshotDir,
      network: c.network,
      engineStaleSeconds: c.engineStaleSeconds,
      logger: jsonLogger,
      gauge: gaugeFromEnv(process.env),
    });
  }
  return compiled(event);
}
