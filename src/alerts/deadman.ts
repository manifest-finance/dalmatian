// Engine dead-man check. Entries armed by their first match; a sweep (EventBridge Scheduler, each
// minute) that raises once when an armed entry is overdue and resolves on the
// next match; each transition claimed in DynamoDB before it is sent and
// confirmed after, so overlapping sweeps send it once and a sweep that died
// mid-send is taken over after PENDING_LEASE_MS; lastSeen only moves forward
// and is clamped to the router's clock. Entries match heartbeats by
// source and network, are code rather than a bundled YAML file, and
// a raise is an ops alarm (OpsAlarm), never a customer alert or a bus event.
import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { GetCommand, UpdateCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { Logger } from "../log.js";
import type { HeartbeatEnvelope } from "./envelope.js";
import type { OpsAlarm } from "./retry.js";
import { stateKey } from "./state.js";

export interface DeadmanEntry {
  id: string;
  match: { source?: string; network?: string };
  /** The longest gap allowed between heartbeats. */
  everyMs: number;
}

/** The sweep runs each minute; a shorter interval could not be told apart from its own lateness. */
export const MIN_EVERY_MS = 2 * 60 * 1000;

/** One entry per deployed engine. Adding a chain adds its engine's entry here. */
export const DEADMAN_ENTRIES: DeadmanEntry[] = [
  {
    id: "engine-ethereum-mainnet",
    match: { source: "engine.ethereum-mainnet", network: "ethereum_mainnet" },
    everyMs: 5 * 60 * 1000,
  },
];

/** Throws on duplicate ids, an empty match or an interval under MIN_EVERY_MS. CI runs it over DEADMAN_ENTRIES. */
export function checkEntries(entries: DeadmanEntry[]): DeadmanEntry[] {
  const seen = new Set<string>();
  for (const e of entries) {
    if (!/^[a-z0-9][a-z0-9.-]{0,62}$/.test(e.id))
      throw new Error(`dead-man entry id ${JSON.stringify(e.id)} is invalid`);
    if (seen.has(e.id)) throw new Error(`dead-man entry id ${e.id} is used twice`);
    seen.add(e.id);
    if (e.match.source === undefined && e.match.network === undefined)
      throw new Error(`dead-man entry ${e.id} matches everything`);
    if (!Number.isInteger(e.everyMs) || e.everyMs < MIN_EVERY_MS)
      throw new Error(`dead-man entry ${e.id} every is under 2m`);
  }
  return entries;
}

export function matchesEntry(entry: DeadmanEntry, h: Pick<HeartbeatEnvelope, "source" | "network">): boolean {
  return (
    (entry.match.source === undefined || entry.match.source === h.source) &&
    (entry.match.network === undefined || entry.match.network === h.network)
  );
}

export type Pending = "raise" | "resolve";
export interface DeadmanRecord {
  lastSeen?: string;
  raisedAt?: string;
  raisedFor?: string;
  pending?: Pending;
  pendingAt?: string;
}

export interface DeadmanStore {
  recordSeen(id: string, at: string): Promise<void>;
  get(id: string): Promise<DeadmanRecord>;
  claimRaise(id: string, lastSeen: string, raisedAt: string): Promise<boolean>;
  claimResolve(id: string, raisedAt: string, at: string): Promise<boolean>;
  retakePending(id: string, pending: Pending, pendingAt: string | undefined, at: string): Promise<boolean>;
  releasePending(id: string, pendingAt: string): Promise<void>;
  confirmRaise(id: string, raisedAt: string): Promise<void>;
  confirmResolve(id: string, raisedAt: string): Promise<void>;
}

const clampToNow = (at: string, now: number) => {
  const t = Date.parse(at);
  return new Date(Number.isNaN(t) ? now : Math.min(t, now)).toISOString();
};

/** In-memory DeadmanStore with the DynamoDB implementation's conditions. */
export class MemoryDeadmanStore implements DeadmanStore {
  readonly records = new Map<string, DeadmanRecord>();
  constructor(private readonly now: () => number = Date.now) {}

  private rec(id: string): DeadmanRecord {
    let r = this.records.get(id);
    if (!r) this.records.set(id, (r = {}));
    return r;
  }
  async recordSeen(id: string, at: string): Promise<void> {
    const r = this.rec(id);
    const seen = clampToNow(at, this.now());
    if (r.lastSeen === undefined || r.lastSeen < seen) r.lastSeen = seen;
  }
  async get(id: string): Promise<DeadmanRecord> {
    return { ...this.records.get(id) };
  }
  async claimRaise(id: string, lastSeen: string, raisedAt: string): Promise<boolean> {
    const r = this.rec(id);
    if (r.lastSeen !== lastSeen || r.raisedAt !== undefined) return false;
    Object.assign(r, { raisedAt, raisedFor: lastSeen, pending: "raise", pendingAt: raisedAt });
    return true;
  }
  async claimResolve(id: string, raisedAt: string, at: string): Promise<boolean> {
    const r = this.rec(id);
    if (r.raisedAt !== raisedAt || !(r.lastSeen! > r.raisedFor!) || r.pending !== undefined) return false;
    Object.assign(r, { pending: "resolve", pendingAt: at });
    return true;
  }
  async retakePending(id: string, pending: Pending, pendingAt: string | undefined, at: string): Promise<boolean> {
    const r = this.rec(id);
    if (r.pending !== pending || r.pendingAt !== pendingAt) return false;
    r.pendingAt = at;
    return true;
  }
  async releasePending(id: string, pendingAt: string): Promise<void> {
    const r = this.rec(id);
    if (r.pendingAt === pendingAt) delete r.pendingAt;
  }
  async confirmRaise(id: string, raisedAt: string): Promise<void> {
    const r = this.rec(id);
    if (r.raisedAt === raisedAt && r.pending === "raise") {
      delete r.pending;
      delete r.pendingAt;
    }
  }
  async confirmResolve(id: string, raisedAt: string): Promise<void> {
    const r = this.rec(id);
    if (r.raisedAt === raisedAt && r.pending === "resolve") {
      for (const k of ["raisedAt", "raisedFor", "pending", "pendingAt"] as const) delete r[k];
    }
  }
}

/**
 * Dead-man state in the router's state table, under `deadman#<id>`. No
 * `expires_at`: a silent engine must keep its last-seen, and a raised alarm
 * must stay raised until a heartbeat resolves it.
 */
export class DynamoDeadmanStore implements DeadmanStore {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly now: () => number = Date.now,
  ) {}

  private async update(id: string, input: Omit<UpdateCommand["input"], "TableName" | "Key">): Promise<boolean> {
    try {
      await this.db.send(new UpdateCommand({ TableName: this.table, Key: stateKey(`deadman#${id}`), ...input }));
      return true;
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) return false;
      throw err;
    }
  }

  async recordSeen(id: string, at: string): Promise<void> {
    await this.update(id, {
      UpdateExpression: "SET lastSeen = :at",
      ConditionExpression: "attribute_not_exists(lastSeen) OR lastSeen < :at",
      ExpressionAttributeValues: { ":at": clampToNow(at, this.now()) },
    });
  }

  async get(id: string): Promise<DeadmanRecord> {
    const out = await this.db.send(
      new GetCommand({ TableName: this.table, Key: stateKey(`deadman#${id}`), ConsistentRead: true }),
    );
    const i = out.Item ?? {};
    const r: DeadmanRecord = {};
    for (const k of ["lastSeen", "raisedAt", "raisedFor", "pendingAt"] as const)
      if (typeof i[k] === "string") r[k] = i[k];
    if (i.pending === "raise" || i.pending === "resolve") r.pending = i.pending;
    return r;
  }

  claimRaise(id: string, lastSeen: string, raisedAt: string): Promise<boolean> {
    return this.update(id, {
      UpdateExpression: "SET raisedAt = :r, raisedFor = :ls, pending = :p, pendingAt = :r",
      ConditionExpression: "lastSeen = :ls AND attribute_not_exists(raisedAt)",
      ExpressionAttributeValues: { ":r": raisedAt, ":ls": lastSeen, ":p": "raise" },
    });
  }

  claimResolve(id: string, raisedAt: string, at: string): Promise<boolean> {
    return this.update(id, {
      UpdateExpression: "SET pending = :p, pendingAt = :at",
      ConditionExpression: "raisedAt = :r AND lastSeen > raisedFor AND attribute_not_exists(pending)",
      ExpressionAttributeValues: { ":r": raisedAt, ":p": "resolve", ":at": at },
    });
  }

  retakePending(id: string, pending: Pending, pendingAt: string | undefined, at: string): Promise<boolean> {
    const held = pendingAt === undefined ? "attribute_not_exists(pendingAt)" : "pendingAt = :old";
    return this.update(id, {
      UpdateExpression: "SET pendingAt = :at",
      ConditionExpression: `pending = :p AND ${held}`,
      ExpressionAttributeValues: {
        ":p": pending,
        ":at": at,
        ...(pendingAt === undefined ? {} : { ":old": pendingAt }),
      },
    });
  }

  async releasePending(id: string, pendingAt: string): Promise<void> {
    await this.update(id, {
      UpdateExpression: "REMOVE pendingAt",
      ConditionExpression: "pendingAt = :at",
      ExpressionAttributeValues: { ":at": pendingAt },
    });
  }

  async confirmRaise(id: string, raisedAt: string): Promise<void> {
    await this.update(id, {
      UpdateExpression: "REMOVE pending, pendingAt",
      ConditionExpression: "raisedAt = :r AND pending = :p",
      ExpressionAttributeValues: { ":r": raisedAt, ":p": "raise" },
    });
  }

  async confirmResolve(id: string, raisedAt: string): Promise<void> {
    await this.update(id, {
      UpdateExpression: "REMOVE raisedAt, raisedFor, pending, pendingAt",
      ConditionExpression: "raisedAt = :r AND pending = :p",
      ExpressionAttributeValues: { ":r": raisedAt, ":p": "resolve" },
    });
  }
}

/**
 * Longer than one sweep invocation so a live sweep is never overtaken; short
 * enough that a sweep that died mid-send is retried within minutes.
 */
export const PENDING_LEASE_MS = 2 * 60 * 1000;
export type SweepOutcome = "raised" | "resolved" | "unchanged";

export interface SweepDeps {
  entries: DeadmanEntry[];
  store: DeadmanStore;
  opsAlarm: OpsAlarm;
  logger: Logger;
  now?: () => number;
}

const describe = (e: DeadmanEntry) => [e.match.source, e.match.network].filter((x) => x !== undefined).join(" on ");
const minutes = (ms: number) => `${Math.round(ms / 60000)}m`;

/** The sweep handler (EventBridge Scheduler, each minute). Throws at the end if any entry failed. */
export function createSweep(deps: SweepDeps) {
  const now = deps.now ?? Date.now;
  checkEntries(deps.entries);

  async function complete(
    entry: DeadmanEntry,
    pending: Pending,
    rec: Required<Pick<DeadmanRecord, "raisedAt" | "raisedFor" | "lastSeen">>,
    claimedAt: string,
  ): Promise<SweepOutcome> {
    try {
      await deps.opsAlarm.raise({
        id: `deadman:${entry.id}`,
        transition: `deadman:${entry.id}:${rec.raisedAt}:${pending}`,
        title:
          pending === "raise"
            ? `No heartbeat from ${describe(entry)} in ${minutes(entry.everyMs)}`
            : `Heartbeats from ${describe(entry)} resumed`,
        detail: {
          entry: entry.id,
          lastSeen: pending === "raise" ? rec.raisedFor : rec.lastSeen,
          raisedAt: rec.raisedAt,
        },
        resolved: pending === "resolve",
      });
    } catch (err) {
      await deps.store.releasePending(entry.id, claimedAt);
      throw err;
    }
    if (pending === "raise") {
      await deps.store.confirmRaise(entry.id, rec.raisedAt);
      return "raised";
    } else {
      await deps.store.confirmResolve(entry.id, rec.raisedAt);
      return "resolved";
    }
  }

  async function sweepEntry(entry: DeadmanEntry, at: number): Promise<SweepOutcome> {
    const rec = await deps.store.get(entry.id);
    const nowIso = new Date(at).toISOString();
    const overdue = (iso: string) => at - Date.parse(iso) > entry.everyMs;
    if (rec.lastSeen === undefined) {
      return "unchanged"; // Not armed: no heartbeat seen yet.
    } else if (rec.pending !== undefined && rec.raisedAt !== undefined && rec.raisedFor !== undefined) {
      const stale = rec.pendingAt === undefined || at - Date.parse(rec.pendingAt) > PENDING_LEASE_MS;
      if (stale && (await deps.store.retakePending(entry.id, rec.pending, rec.pendingAt, nowIso))) {
        return complete(
          entry,
          rec.pending,
          { raisedAt: rec.raisedAt, raisedFor: rec.raisedFor, lastSeen: rec.lastSeen },
          nowIso,
        );
      }
      return "unchanged";
    } else if (rec.raisedAt !== undefined && rec.raisedFor !== undefined) {
      if (
        rec.lastSeen > rec.raisedFor &&
        !overdue(rec.lastSeen) &&
        (await deps.store.claimResolve(entry.id, rec.raisedAt, nowIso))
      ) {
        return complete(
          entry,
          "resolve",
          { raisedAt: rec.raisedAt, raisedFor: rec.raisedFor, lastSeen: rec.lastSeen },
          nowIso,
        );
      }
      return "unchanged";
    } else if (overdue(rec.lastSeen) && (await deps.store.claimRaise(entry.id, rec.lastSeen, nowIso))) {
      return complete(entry, "raise", { raisedAt: nowIso, raisedFor: rec.lastSeen, lastSeen: rec.lastSeen }, nowIso);
    }
    return "unchanged";
  }

  return async (): Promise<Record<string, SweepOutcome>> => {
    const at = now();
    const outcomes: Record<string, SweepOutcome> = {};
    const failed: string[] = [];
    for (const entry of deps.entries) {
      try {
        outcomes[entry.id] = await sweepEntry(entry, at);
        if (outcomes[entry.id] !== "unchanged")
          deps.logger.info("dead-man transition", { entry: entry.id, outcome: outcomes[entry.id] });
      } catch (err) {
        failed.push(entry.id);
        deps.logger.error("dead-man entry failed", {
          entry: entry.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (failed.length > 0) throw new Error(`dead-man sweep failed for ${failed.join(", ")}`);
    return outcomes;
  };
}
