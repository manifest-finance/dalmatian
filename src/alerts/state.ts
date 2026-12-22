// Router state: dedupe claims, per-(alert, channel) delivery progress, fold
// bursts and channel health. One table with partition key `pk` and TTL attribute
// `expires_at`; per-event delivery records (`evt#`) so a retried record resumes
// where the last attempt stopped instead of repeating sinks that already
// succeeded; fold claims made with conditional writes, measured on the router's
// clock. Every key carries the team; delivery records are per
// (alert, channel) and own the delivery's whole life (lease, retry chain,
// terminal state); fold bursts carry a generation.
//
//   dedupe#<alertId>               owner (the event that claimed it)               7 days
//   evt#<alertId>#<channel>        lease, chain step, attempts, terminal status,
//                                  fold claim or resolve target, provider receipts 7 days
//   fold#["team","channel","mon"]  the monitor's burst on one channel, and the
//                                  latest resolve applied to it                   2 days
//   health#["team","channel"]      why the channel is unhealthy, while it is       none
//
// Keys. The deployed table (infra/dynamodb.tf, deliveries) is keyed `pk` + `sk`; every item
// here is one per partition, so `sk` is the constant STATE_SK and `pk` alone identifies it.
//
// The stored format starts at 025fec2 (fold `resolvedAt`, `resolve` written by
// resolveFold); nothing was deployed before it, so no earlier state is read.
//
// Delivery ownership. Each run of a delivery (the router's, or one retry job's)
// first takes a lease on its evt# record, conditional on three things: the
// record is not terminal (done or dead), no other run holds an unexpired lease,
// and the record's chain step equals the run's step (0 for the router, the
// job's `seq` for a retry). A run that ends without delivering sends exactly
// one next job, with step + 1, and only then advances the record's step and
// releases the lease, in one conditional write. So a duplicate router record
// or a duplicate job copy finds the step moved on, or the lease held, or the
// record terminal, and does nothing; retry limits and terminal states live
// here, not in the message.
//
// Delivery is still at least once: a provider can accept a request whose
// response or whose completion write is then lost, and the next run sends it
// again. Webhooks carry a stable event id for receiver dedupe; Discord and
// Slack have no idempotency key, so a duplicate message is possible there.
import { randomUUID } from "node:crypto";
import { ConditionalCheckFailedException, TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";

/** Repeats of one monitor on one channel within this gap fold into one burst. */
export const FOLD_WINDOW_MS = 5 * 60 * 1000;
const DEDUPE_TTL_S = 7 * 24 * 3600;
const DELIVERY_TTL_S = 7 * 24 * 3600;
// Longer than the fold window so a resolve can still find the burst it closes.
const FOLD_TTL_S = 2 * 24 * 3600;
const MAX_CLAIM_TRIES = 25;

/** One burst of one monitor's alerts on one channel. */
export interface FoldRecord {
  /** Stable for the burst's life; every edit, message change and close is scoped to it. */
  generation: string;
  /** The alert that opened the burst. */
  firstAlertId: string;
  firstAt: string;
  count: number;
  lastAt: string;
  /** Discord only: the message the burst edits. */
  messageId?: string;
}

/**
 * The fold role a firing alert took on one channel. `late`: the alert occurred
 * no later than a resolve already applied to the monitor (`closedAt` is that
 * resolve's time), so it neither reopens nor joins a burst, including one that
 * opened after the resolve.
 */
export type FoldClaim = { role: "first" | "repeat"; record: FoldRecord } | { role: "late"; closedAt: string };

/** What a resolve closes, decided and applied before its first request and kept for its retries. */
export type ResolveTarget =
  /** The open burst, which began no later than the resolve occurred. */
  | { kind: "close"; fold: FoldRecord }
  /** The open burst began after the resolve occurred: the resolve is older, and leaves it alone. */
  | { kind: "stale" }
  /** No burst is open. */
  | { kind: "none" };

/** A provider step a delivery completed, so its retry does not repeat it. */
export type Step = "post" | "edit" | "notice" | "fold-message";

/** What one alert's delivery to one channel has done so far. */
export interface DeliveryRecord {
  status?: "done" | "dead";
  /** The chain step the next run must carry. Absent means 0. */
  seq?: number;
  /** Delivery attempts made (requests tried), across every run. */
  attempts?: number;
  /** Epoch ms of the first run; the job age limit counts from it. */
  firstAt?: number;
  /** Epoch ms before which no request is made: a destination's Retry-After. */
  notBefore?: number;
  fold?: FoldClaim;
  resolve?: ResolveTarget;
  steps?: Step[];
  /** The receipt of the message this delivery posted (Discord). */
  messageId?: string;
  /** With messageId: the deleted burst message it replaces, until the burst points at it. */
  replacing?: string;
  /** A dead letter decided but not yet committed: a redelivery publishes it again and settles dead. */
  terminal?: DeadIntent;
}

/** The dead letter a run decided on, kept so its publication can be repeated identically. */
export interface DeadIntent {
  reason: string;
  attempt: number;
  error: string;
  failedAt: string;
  firstFailedAt: string;
}

export type AcquireResult =
  | { outcome: "acquired"; record: DeliveryRecord }
  /** Already delivered or dead-lettered. */
  | { outcome: "done" }
  /** The chain moved past this run's step: a duplicate or superseded copy. */
  | { outcome: "stale" }
  /** Another run of the same step holds the lease. It finishes or its own message is redelivered. */
  | { outcome: "held" }
  /** A job for the next step arrived before the run that sent it committed. */
  | { outcome: "early" };

/** How a run ends. `next` advances the chain to `seq` (the job just sent). */
export type Settle =
  { status: "done" } | { status: "dead" } | { status: "next"; seq: number; attempts: number; notBefore?: number };

export interface ChannelHealth {
  status: "unhealthy";
  /** The allowlisted error code of the failure that marked it. */
  reason: string;
  at: string;
}

export interface RouterState {
  /**
   * Claim the alert for `owner` (the bus event id). "duplicate" when another
   * event claimed it first: the same (team, monitor, tx, log_index) was already
   * accepted. A retry by the owner claims again.
   */
  claimAlert(alertId: string, owner: string): Promise<"claimed" | "duplicate">;
  getDelivery(alertId: string, channel: string): Promise<DeliveryRecord>;
  /** Take the delivery's lease for one run (see the file comment). */
  acquire(
    alertId: string,
    channel: string,
    run: { owner: string; seq: number; leaseMs: number },
  ): Promise<AcquireResult>;
  /** Checkpoint progress under the lease (receipts, steps, resolve target). False when the lease was lost. */
  checkpoint(alertId: string, channel: string, owner: string, patch: DeliveryRecord): Promise<boolean>;
  /** End the run and release the lease. False when the lease was lost (another run took over). */
  settle(alertId: string, channel: string, owner: string, how: Settle): Promise<boolean>;
  /** Release the lease without a transition, after an unexpected failure. */
  release(alertId: string, channel: string, owner: string): Promise<void>;
  /**
   * The alert's fold role on the channel, claimed once: the claim and the
   * delivery record's copy of it are one atomic write, so a retry returns the
   * stored claim and never counts the alert twice. Opens a burst when there is
   * none, the last one saw nothing for FOLD_WINDOW_MS, or the last one was
   * closed by a resolve older than `at`.
   */
  claimFold(key: string, alertId: string, channel: string, at: string): Promise<FoldClaim>;
  /**
   * Store the burst's Discord message, only while `generation` is the open
   * burst: when it has none yet, or, with `replacing`, when the stored one is
   * still `replacing`. False otherwise.
   */
  setFoldMessage(key: string, generation: string, messageId: string, replacing?: string): Promise<boolean>;
  /** The open burst, if any. */
  getFold(key: string): Promise<FoldRecord | undefined>;
  /**
   * Decide a resolve's target and apply it, before any provider request, in one
   * atomic write with the delivery record's copy: close the open burst when it
   * began no later than `at`, and raise the monitor's resolved-at mark to `at`.
   * The mark outlives later bursts, so a firing that occurred no later than it
   * is late whenever it arrives. A retry returns the stored target. Undefined
   * when `owner` no longer holds the delivery's lease.
   */
  resolveFold(
    key: string,
    alertId: string,
    channel: string,
    owner: string,
    at: string,
  ): Promise<ResolveTarget | undefined>;
  markUnhealthy(team: string, channel: string, health: Omit<ChannelHealth, "status">): Promise<void>;
  markHealthy(team: string, channel: string): Promise<void>;
  getHealth(team: string, channel: string): Promise<ChannelHealth | undefined>;
}

export const foldKey = (team: string, channel: string, monitor: string) =>
  `fold#${JSON.stringify([team, channel, monitor])}`;
const healthKey = (team: string, channel: string) => `health#${JSON.stringify([team, channel])}`;

type Clock = () => number;

/** The stored fold item: the monitor's last burst (open, or closed at `closedAt`) and its latest resolve. */
interface FoldItem {
  v: number;
  closedAt?: string;
  /** The latest resolve applied; firings that occurred no later than it are late. Kept across bursts. */
  resolvedAt?: string;
  seenAt?: number;
  burst?: FoldRecord;
}

/** Decide a firing's claim from the fold item as read, and the item to write. */
function decideClaim(
  item: FoldItem | undefined,
  alertId: string,
  at: string,
  now: number,
): { claim: FoldClaim; next?: FoldItem } {
  const v = (item?.v ?? 0) + 1;
  const resolvedAt = item?.resolvedAt;
  const keep = resolvedAt !== undefined ? { resolvedAt } : {};
  const open = item?.burst !== undefined && item.closedAt === undefined;
  if (resolvedAt !== undefined && at <= resolvedAt) {
    return { claim: { role: "late", closedAt: resolvedAt } };
  } else if (open && item.seenAt !== undefined && item.seenAt >= now - FOLD_WINDOW_MS) {
    const burst = { ...item.burst!, count: item.burst!.count + 1, lastAt: at };
    return { claim: { role: "repeat", record: burst }, next: { v, seenAt: now, burst, ...keep } };
  } else {
    const burst: FoldRecord = { generation: randomUUID(), firstAlertId: alertId, firstAt: at, count: 1, lastAt: at };
    return { claim: { role: "first", record: burst }, next: { v, seenAt: now, burst, ...keep } };
  }
}

/** Decide a resolve's target from the fold item as read, and the item to write (none when nothing changes). */
function decideResolve(item: FoldItem | undefined, at: string): { target: ResolveTarget; next?: FoldItem } {
  const open = item?.burst !== undefined && item.closedAt === undefined ? item.burst : undefined;
  let target: ResolveTarget;
  if (open === undefined) {
    target = { kind: "none" };
  } else if (open.firstAt <= at) {
    target = { kind: "close", fold: open };
  } else {
    // The open burst began after the resolve occurred: the resolve is older and leaves it open.
    target = { kind: "stale" };
  }
  const raised = item?.resolvedAt === undefined || item.resolvedAt < at;
  if (target.kind !== "close" && !raised) {
    return { target };
  } else {
    const next: FoldItem = { ...structuredClone(item ?? { v: 0 }), v: (item?.v ?? 0) + 1 };
    if (raised) next.resolvedAt = at;
    if (target.kind === "close") next.closedAt = at;
    return { target, next };
  }
}

interface MemoryDelivery extends DeliveryRecord {
  leaseOwner?: string;
  leaseUntil?: number;
}

/** In-memory RouterState with the DynamoDB implementation's semantics. */
export class MemoryRouterState implements RouterState {
  readonly claims = new Map<string, string>();
  readonly deliveries = new Map<string, MemoryDelivery>();
  readonly folds = new Map<string, FoldItem>();
  readonly health = new Map<string, ChannelHealth>();
  /** Test hook: fail the next settle calls with this error, once each. */
  readonly failSettle: Error[] = [];

  constructor(readonly now: Clock = Date.now) {}

  private d(alertId: string, channel: string): MemoryDelivery {
    const k = JSON.stringify([alertId, channel]);
    let rec = this.deliveries.get(k);
    if (!rec) this.deliveries.set(k, (rec = {}));
    return rec;
  }

  async claimAlert(alertId: string, owner: string): Promise<"claimed" | "duplicate"> {
    const held = this.claims.get(alertId);
    if (held === undefined || held === owner) {
      this.claims.set(alertId, owner);
      return "claimed";
    } else {
      return "duplicate";
    }
  }

  async getDelivery(alertId: string, channel: string): Promise<DeliveryRecord> {
    return publicRecord(this.d(alertId, channel));
  }

  async acquire(
    alertId: string,
    channel: string,
    run: { owner: string; seq: number; leaseMs: number },
  ): Promise<AcquireResult> {
    const rec = this.d(alertId, channel);
    const now = this.now();
    const seq = rec.seq ?? 0;
    if (rec.status !== undefined) {
      return { outcome: "done" };
    } else if (run.seq < seq) {
      return { outcome: "stale" };
    } else if (run.seq > seq) {
      return { outcome: "early" };
    } else if (rec.leaseUntil !== undefined && rec.leaseUntil >= now && rec.leaseOwner !== run.owner) {
      return { outcome: "held" };
    } else {
      rec.leaseOwner = run.owner;
      rec.leaseUntil = now + run.leaseMs;
      rec.firstAt ??= now;
      return { outcome: "acquired", record: publicRecord(rec) };
    }
  }

  private holds(rec: MemoryDelivery, owner: string): boolean {
    return rec.leaseOwner === owner && rec.status === undefined;
  }

  async checkpoint(alertId: string, channel: string, owner: string, patch: DeliveryRecord): Promise<boolean> {
    const rec = this.d(alertId, channel);
    if (!this.holds(rec, owner)) return false;
    Object.assign(rec, structuredClone(patch));
    return true;
  }

  async settle(alertId: string, channel: string, owner: string, how: Settle): Promise<boolean> {
    const fail = this.failSettle.shift();
    if (fail) throw fail;
    const rec = this.d(alertId, channel);
    if (!this.holds(rec, owner)) return false;
    if (how.status === "next") {
      rec.seq = how.seq;
      rec.attempts = how.attempts;
      if (how.notBefore !== undefined) rec.notBefore = how.notBefore;
    } else {
      rec.status = how.status;
    }
    delete rec.leaseOwner;
    delete rec.leaseUntil;
    return true;
  }

  async release(alertId: string, channel: string, owner: string): Promise<void> {
    const rec = this.d(alertId, channel);
    if (rec.leaseOwner === owner) {
      delete rec.leaseOwner;
      delete rec.leaseUntil;
    }
  }

  async claimFold(key: string, alertId: string, channel: string, at: string): Promise<FoldClaim> {
    const rec = this.d(alertId, channel);
    if (rec.fold) return structuredClone(rec.fold);
    const { claim, next } = decideClaim(this.folds.get(key), alertId, at, this.now());
    if (next) this.folds.set(key, next);
    rec.fold = structuredClone(claim);
    return claim;
  }

  async setFoldMessage(key: string, generation: string, messageId: string, replacing?: string): Promise<boolean> {
    const f = this.folds.get(key);
    const burst = f && f.closedAt === undefined ? f.burst : undefined;
    const allowed =
      burst !== undefined &&
      burst.generation === generation &&
      (replacing === undefined ? burst.messageId === undefined : burst.messageId === replacing);
    if (allowed) burst.messageId = messageId;
    return allowed;
  }

  async getFold(key: string): Promise<FoldRecord | undefined> {
    const f = this.folds.get(key);
    return f?.burst && f.closedAt === undefined ? structuredClone(f.burst) : undefined;
  }

  async resolveFold(
    key: string,
    alertId: string,
    channel: string,
    owner: string,
    at: string,
  ): Promise<ResolveTarget | undefined> {
    const rec = this.d(alertId, channel);
    if (!this.holds(rec, owner)) {
      return undefined;
    } else if (rec.resolve) {
      return structuredClone(rec.resolve);
    } else {
      const { target, next } = decideResolve(this.folds.get(key), at);
      if (next) this.folds.set(key, next);
      rec.resolve = structuredClone(target);
      return structuredClone(target);
    }
  }

  async markUnhealthy(team: string, channel: string, health: Omit<ChannelHealth, "status">): Promise<void> {
    this.health.set(healthKey(team, channel), { status: "unhealthy", ...health });
  }

  async markHealthy(team: string, channel: string): Promise<void> {
    this.health.delete(healthKey(team, channel));
  }

  async getHealth(team: string, channel: string): Promise<ChannelHealth | undefined> {
    const h = this.health.get(healthKey(team, channel));
    return h ? { ...h } : undefined;
  }
}

function publicRecord(rec: MemoryDelivery): DeliveryRecord {
  const { leaseOwner: _o, leaseUntil: _u, ...rest } = rec;
  return structuredClone(rest);
}

function toFold(i: Record<string, unknown>): FoldRecord {
  return {
    generation: String(i.generation),
    firstAlertId: String(i.firstAlertId),
    firstAt: String(i.firstAt),
    count: Number(i.count),
    lastAt: String(i.lastAt),
    ...(typeof i.messageId === "string" ? { messageId: i.messageId } : {}),
  };
}

function toFoldItem(i: Record<string, unknown> | undefined): FoldItem | undefined {
  if (!i) return undefined;
  return {
    v: Number(i.v ?? 0),
    ...(typeof i.closedAt === "string" ? { closedAt: i.closedAt } : {}),
    ...(typeof i.resolvedAt === "string" ? { resolvedAt: i.resolvedAt } : {}),
    ...(typeof i.seenAt === "number" ? { seenAt: i.seenAt } : {}),
    ...(typeof i.generation === "string" ? { burst: toFold(i) } : {}),
  };
}

function toRecord(i: Record<string, unknown>): DeliveryRecord {
  const r: DeliveryRecord = {};
  if (i.status === "done" || i.status === "dead") r.status = i.status;
  if (typeof i.seq === "number") r.seq = i.seq;
  if (typeof i.attempts === "number") r.attempts = i.attempts;
  if (typeof i.firstAt === "number") r.firstAt = i.firstAt;
  if (typeof i.notBefore === "number") r.notBefore = i.notBefore;
  if (i.fold && typeof i.fold === "object") r.fold = i.fold as FoldClaim;
  if (i.resolve && typeof i.resolve === "object") r.resolve = i.resolve as ResolveTarget;
  if (Array.isArray(i.steps)) r.steps = i.steps as Step[];
  if (typeof i.messageId === "string") r.messageId = i.messageId;
  if (typeof i.replacing === "string") r.replacing = i.replacing;
  if (i.terminal && typeof i.terminal === "object") r.terminal = i.terminal as DeadIntent;
  return r;
}

async function conditional<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof ConditionalCheckFailedException) return undefined;
    throw err;
  }
}

/** The sort key of every router state item: the table is keyed pk + sk, the items by pk alone. */
export const STATE_SK = "state";
/** The full key of the router state item `pk`. */
export const stateKey = (pk: string) => ({ pk, sk: STATE_SK });

export class DynamoRouterState implements RouterState {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly now: Clock = Date.now,
  ) {}

  private ttl(seconds: number): number {
    return Math.floor(this.now() / 1000) + seconds;
  }

  private evt = (alertId: string, channel: string) => stateKey(`evt#${alertId}#${channel}`);

  private async get(key: Record<string, string>): Promise<Record<string, unknown> | undefined> {
    const out = await this.db.send(new GetCommand({ TableName: this.table, Key: key, ConsistentRead: true }));
    return out.Item;
  }

  async claimAlert(alertId: string, owner: string): Promise<"claimed" | "duplicate"> {
    const ok = await conditional(
      this.db.send(
        new PutCommand({
          TableName: this.table,
          Item: { ...stateKey(`dedupe#${alertId}`), owner, expires_at: this.ttl(DEDUPE_TTL_S) },
          ConditionExpression: "attribute_not_exists(pk) OR #o = :o",
          ExpressionAttributeNames: { "#o": "owner" },
          ExpressionAttributeValues: { ":o": owner },
        }),
      ),
    );
    return ok ? "claimed" : "duplicate";
  }

  async getDelivery(alertId: string, channel: string): Promise<DeliveryRecord> {
    return toRecord((await this.get(this.evt(alertId, channel))) ?? {});
  }

  async acquire(
    alertId: string,
    channel: string,
    run: { owner: string; seq: number; leaseMs: number },
  ): Promise<AcquireResult> {
    const now = this.now();
    const seqCondition = run.seq === 0 ? "(attribute_not_exists(seq) OR seq = :seq)" : "seq = :seq";
    const out = await conditional(
      this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: this.evt(alertId, channel),
          UpdateExpression:
            "SET leaseOwner = :me, leaseUntil = :until, firstAt = if_not_exists(firstAt, :now), expires_at = :ttl",
          ConditionExpression:
            `attribute_not_exists(#st) AND ${seqCondition} AND ` +
            "(attribute_not_exists(leaseUntil) OR leaseUntil < :now OR leaseOwner = :me)",
          ExpressionAttributeNames: { "#st": "status" },
          ExpressionAttributeValues: {
            ":me": run.owner,
            ":until": now + run.leaseMs,
            ":now": now,
            ":seq": run.seq,
            ":ttl": this.ttl(DELIVERY_TTL_S),
          },
          ReturnValues: "ALL_NEW",
        }),
      ),
    );
    if (out) return { outcome: "acquired", record: toRecord(out.Attributes ?? {}) };
    const rec = toRecord((await this.get(this.evt(alertId, channel))) ?? {});
    const seq = rec.seq ?? 0;
    if (rec.status !== undefined) {
      return { outcome: "done" };
    } else if (run.seq < seq) {
      return { outcome: "stale" };
    } else if (run.seq > seq) {
      return { outcome: "early" };
    } else {
      return { outcome: "held" };
    }
  }

  private leaseHeld = "leaseOwner = :me AND attribute_not_exists(#st)";

  /** The fold item as stored, with its TTL. */
  private foldAttrs(key: string, f: FoldItem): Record<string, unknown> {
    return {
      ...stateKey(key),
      v: f.v,
      ...(f.seenAt !== undefined ? { seenAt: f.seenAt } : {}),
      ...(f.closedAt !== undefined ? { closedAt: f.closedAt } : {}),
      ...(f.resolvedAt !== undefined ? { resolvedAt: f.resolvedAt } : {}),
      // A repeat's burst keeps the message id read with `v`; setFoldMessage bumps `v`.
      ...f.burst,
      expires_at: this.ttl(FOLD_TTL_S),
    };
  }

  /** Write `next` (or only check) the fold item, conditional on it being unchanged since `item` was read. */
  private foldWrite(key: string, item: FoldItem | undefined, next: FoldItem | undefined) {
    const guard =
      item === undefined
        ? { ConditionExpression: "attribute_not_exists(pk)" }
        : { ConditionExpression: "v = :v", ExpressionAttributeValues: { ":v": item.v } };
    return next
      ? { Put: { TableName: this.table, Item: this.foldAttrs(key, next), ...guard } }
      : { ConditionCheck: { TableName: this.table, Key: stateKey(key), ...guard } };
  }

  async checkpoint(alertId: string, channel: string, owner: string, patch: DeliveryRecord): Promise<boolean> {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return true;
    const ok = await conditional(
      this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: this.evt(alertId, channel),
          UpdateExpression: `SET ${entries.map((_, i) => `#k${i} = :v${i}`).join(", ")}`,
          ConditionExpression: this.leaseHeld,
          ExpressionAttributeNames: {
            "#st": "status",
            ...Object.fromEntries(entries.map(([k], i) => [`#k${i}`, k])),
          },
          ExpressionAttributeValues: {
            ":me": owner,
            ...Object.fromEntries(entries.map(([, v], i) => [`:v${i}`, v])),
          },
        }),
      ),
    );
    return ok !== undefined;
  }

  async settle(alertId: string, channel: string, owner: string, how: Settle): Promise<boolean> {
    const values: Record<string, unknown> = { ":me": owner };
    let set: string;
    if (how.status === "next") {
      set = "seq = :seq, attempts = :a";
      values[":seq"] = how.seq;
      values[":a"] = how.attempts;
      if (how.notBefore !== undefined) {
        set += ", notBefore = :nb";
        values[":nb"] = how.notBefore;
      }
    } else {
      set = "#st = :status";
      values[":status"] = how.status;
    }
    const ok = await conditional(
      this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: this.evt(alertId, channel),
          UpdateExpression: `SET ${set} REMOVE leaseOwner, leaseUntil`,
          ConditionExpression: this.leaseHeld,
          ExpressionAttributeNames: { "#st": "status" },
          ExpressionAttributeValues: values,
        }),
      ),
    );
    return ok !== undefined;
  }

  async release(alertId: string, channel: string, owner: string): Promise<void> {
    await conditional(
      this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: this.evt(alertId, channel),
          UpdateExpression: "REMOVE leaseOwner, leaseUntil",
          ConditionExpression: "leaseOwner = :me",
          ExpressionAttributeValues: { ":me": owner },
        }),
      ),
    );
  }

  async claimFold(key: string, alertId: string, channel: string, at: string): Promise<FoldClaim> {
    for (let i = 0; i < MAX_CLAIM_TRIES; i += 1) {
      const rec = toRecord((await this.get(this.evt(alertId, channel))) ?? {});
      if (rec.fold) return rec.fold;
      const item = toFoldItem(await this.get(stateKey(key)));
      const now = this.now();
      const { claim, next } = decideClaim(item, alertId, at, now);
      try {
        await this.db.send(
          new TransactWriteCommand({
            TransactItems: [
              this.foldWrite(key, item, next),
              {
                Update: {
                  TableName: this.table,
                  Key: this.evt(alertId, channel),
                  UpdateExpression: "SET fold = :claim, expires_at = :ttl",
                  ConditionExpression: "attribute_not_exists(fold)",
                  ExpressionAttributeValues: { ":claim": claim, ":ttl": this.ttl(DELIVERY_TTL_S) },
                },
              },
            ],
          }),
        );
        return claim;
      } catch (err) {
        // The burst moved or another run stored this delivery's claim: read again.
        if (!(err instanceof TransactionCanceledException)) throw err;
      }
    }
    throw new Error("fold claim did not settle");
  }

  async setFoldMessage(key: string, generation: string, messageId: string, replacing?: string): Promise<boolean> {
    const ok = await conditional(
      this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: stateKey(key),
          UpdateExpression: "SET messageId = :m, v = v + :one",
          ConditionExpression:
            "generation = :g AND attribute_not_exists(closedAt) AND " +
            (replacing === undefined ? "attribute_not_exists(messageId)" : "messageId = :old"),
          ExpressionAttributeValues: {
            ":m": messageId,
            ":g": generation,
            ":one": 1,
            ...(replacing !== undefined ? { ":old": replacing } : {}),
          },
        }),
      ),
    );
    return ok !== undefined;
  }

  async getFold(key: string): Promise<FoldRecord | undefined> {
    const item = toFoldItem(await this.get(stateKey(key)));
    return item?.burst && item.closedAt === undefined ? item.burst : undefined;
  }

  async resolveFold(
    key: string,
    alertId: string,
    channel: string,
    owner: string,
    at: string,
  ): Promise<ResolveTarget | undefined> {
    for (let i = 0; i < MAX_CLAIM_TRIES; i += 1) {
      const raw = (await this.get(this.evt(alertId, channel))) ?? {};
      const rec = toRecord(raw);
      if (raw.leaseOwner !== owner || rec.status !== undefined) {
        return undefined;
      } else if (rec.resolve) {
        return rec.resolve;
      }
      const item = toFoldItem(await this.get(stateKey(key)));
      const { target, next } = decideResolve(item, at);
      try {
        await this.db.send(
          new TransactWriteCommand({
            TransactItems: [
              this.foldWrite(key, item, next),
              {
                Update: {
                  TableName: this.table,
                  Key: this.evt(alertId, channel),
                  UpdateExpression: "SET #r = :t",
                  ConditionExpression: `${this.leaseHeld} AND attribute_not_exists(#r)`,
                  ExpressionAttributeNames: { "#st": "status", "#r": "resolve" },
                  ExpressionAttributeValues: { ":me": owner, ":t": target },
                },
              },
            ],
          }),
        );
        return target;
      } catch (err) {
        // The fold moved, or the lease or the stored target changed: read again.
        if (!(err instanceof TransactionCanceledException)) throw err;
      }
    }
    throw new Error("resolve did not settle");
  }

  async markUnhealthy(team: string, channel: string, health: Omit<ChannelHealth, "status">): Promise<void> {
    await this.db.send(
      new PutCommand({
        TableName: this.table,
        Item: { ...stateKey(healthKey(team, channel)), team, channel, status: "unhealthy", ...health },
      }),
    );
  }

  async markHealthy(team: string, channel: string): Promise<void> {
    await this.db.send(new DeleteCommand({ TableName: this.table, Key: stateKey(healthKey(team, channel)) }));
  }

  async getHealth(team: string, channel: string): Promise<ChannelHealth | undefined> {
    const i = await this.get(stateKey(healthKey(team, channel)));
    return i ? { status: "unhealthy", reason: String(i.reason), at: String(i.at) } : undefined;
  }
}
