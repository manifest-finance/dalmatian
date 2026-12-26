// Storage interfaces. Handlers depend only on these; MemoryStores backs the tests
// and local runs, DynamoStores backs deployed environments.
import { TEAM_ITEM_WORST_CASE_BYTES } from "../domain/limits.js";
import type { FeedbackRecord } from "../domain/feedback.js";
import type { Actor, InviteRecord, MemberRecord, Role } from "../domain/teams.js";
import type { TokenRecord } from "../domain/tokens.js";
import type { AddressKey, SharedFunctions } from "../compiler/declarations.js";
import type { Identity } from "../auth/verifier.js";
import type { Alert, Channel, ChannelType, Monitor, Team } from "../domain/types.js";
import type {
  Attempt,
  AttemptFields,
  AttemptState,
  BillingRecord,
  CleanupPatch,
  CleanupRow,
  CleanupState,
  NewAttempt,
  PendingAction,
  SyncDecision,
} from "../domain/billing.js";
import type { EngineStatusFile } from "../engine/status-file.js";

export type ApplyOutcome =
  | { ok: true; team: Team }
  /** The revision moved since the caller read it. */
  | { ok: false; reason: "stale"; current: number }
  /** A channel the monitors name was deleted since validation; `team` is the current state. */
  | { ok: false; reason: "missing_channel"; team: Team }
  /** The set has more monitors than the team's limit at the time of the write. */
  | { ok: false; reason: "quota"; limit: number; count: number }
  /**
   * An index entry of shared function declarations (`shared` in applyMonitors) changed since the caller read it,
   * or another write raced this one; nothing was written. The caller reads the entries again, checks again and
   * retries.
   */
  | { ok: false; reason: "contended" }
  /**
   * The index of shared function declarations has not been built (scripts/index-functions.ts writes its marker
   * last), so an apply that changes declarations cannot be checked against monitors stored before it. Nothing was
   * written.
   */
  | { ok: false; reason: "unindexed" }
  /** The monitor set does not fit in the store's per-team item. */
  | { ok: false; reason: "too_large" };

/** One channel a monitor delivers to, as the alert path reads it. `secret` is ciphertext. */
export interface ChannelRoute {
  name: string;
  type: ChannelType;
  secret: string;
}

/** The fixed window test alert sends are counted in (TeamStore.takeTestSend): one minute, aligned to the epoch. */
export const TEST_SEND_WINDOW_MS = 60_000;

/** "limit": the team already has MAX_CHANNELS_PER_TEAM channels. */
/** "gone": the team was deleted, checked in the same write, so no secret lands on a tombstone. */
export type AddChannelOutcome = "created" | "exists" | "limit" | "gone";

/**
 * Team management. Every principal-taking read treats a deleted team as absent; a deleted team's slug
 * stays taken, so a later team never inherits a member, invite or token item left behind.
 */
export interface TeamManagementStore {
  /**
   * Creates a team with `owner` as its only member (role owner), in one atomic write: "exists" when the slug is
   * taken (by a live or deleted team), "limit" when `creator` already has `maxCreated` teams that still exist.
   */
  createTeam(
    team: { slug: string; name: string; plan: string; limit: number | null },
    owner: string,
    creator: string,
    maxCreated: number,
    at: number,
  ): Promise<"created" | "exists" | "limit">;
  /**
   * Owner-only writes take the acting person and re-check that they own the team against the membership snapshot
   * the write is conditional on (every membership change advances it), re-reading and re-checking after a conflict.
   * "forbidden": the actor is not an owner at the snapshot that would commit. "not_found": the team is gone.
   */
  renameTeam(slug: string, name: string, actor: Actor): Promise<"renamed" | "forbidden" | "not_found">;
  /**
   * Deletes the team, on condition that its revision is still `revision`, it has no monitors, its billing
   * version is still `billingVersion` (the caller has checked that no subscription is live and no upgrade is in
   * progress at that version) and the actor still owns it. Deletion keeps a tombstone at the slug, without monitors
   * or channels, which hides the team at once. The caller then revokes the team's tokens and calls
   * clearDeletedTeam, in that order, so that a failure in between leaves the team in deletedTeams for a retry.
   * "conflict": a condition failed; nothing was deleted.
   *
   * It moves the billing version, so a sync that read the state before the tombstone cannot commit after it.
   *
   * `forget` (account deletion) also leaves the tombstone without the team's name and creator, so it keeps
   * only what holds the slug, and drops the billing email in the same write. `onlyMember` answers "conflict" when
   * any other person or organization belongs to the team at the membership the delete commits on, so a person who
   * joined a moment ago never loses the team.
   */
  deleteTeam(
    slug: string,
    revision: number,
    billingVersion: number,
    actor: Actor,
    opts?: { forget?: boolean; onlyMember?: string },
  ): Promise<"deleted" | "conflict" | "forbidden">;
  /**
   * The deleted teams that still hold the principal's member item, because the delete stopped before
   * clearDeletedTeam finished, and those of `slugs` that are deleted. Never a team that exists.
   */
  deletedTeams(principal: string, slugs?: string[]): Promise<string[]>;
  /**
   * Removes a deleted team's invites, then its people and organizations, `last` after every other, so that person
   * still finds it with deletedTeams after a failure. Nothing for a team that is not deleted. Safe to repeat.
   */
  clearDeletedTeam(slug: string, last?: string): Promise<void>;
  /** The team's people and organizations (not team tokens), ordered by principal. */
  members(slug: string): Promise<MemberRecord[]>;
  /** "last_owner": the change would leave the team with no person as owner. Checked atomically with ownership. */
  setRole(
    slug: string,
    principal: string,
    role: Role,
    at: number,
    actor: Actor,
  ): Promise<"updated" | "not_found" | "last_owner" | "forbidden">;
  /**
   * "last_owner": the removal would leave the team with no person as owner. The actor may remove their own user
   * principal; anything else takes an owner (domain mayRemove). Checked atomically.
   */
  removeMember(
    slug: string,
    principal: string,
    actor: Actor,
  ): Promise<"removed" | "not_found" | "last_owner" | "forbidden">;
  /** Stores an invite unless the team already holds `maxOpen` open invites at `now`; checked atomically with ownership. */
  createInvite(
    invite: InviteRecord,
    maxOpen: number,
    now: number,
    actor: Actor,
  ): Promise<"created" | "limit" | "forbidden">;
  /** The team's open invites at `now`, oldest first. */
  listInvites(slug: string, now: number): Promise<InviteRecord[]>;
  /** An invite by id, read consistently; null when unknown, redeemed or revoked (expired ones are returned). */
  getInvite(id: string): Promise<InviteRecord | null>;
  /** Revokes an open invite of the team; not_found if it is unknown, redeemed, revoked or expired at `now`. */
  revokeInvite(slug: string, id: string, now: number, actor: Actor): Promise<"revoked" | "not_found" | "forbidden">;
  /**
   * Redeems the invite for the actor: adds their user principal to the team with the invite's role and label and
   * deletes the invite, atomically, on condition that the invite is still open at `now`, the team still exists and
   * its membership is unchanged since the actor was found not to belong. "member": the actor already belongs through
   * any verified principal (an organization included); nothing is written and the code stays open. "not_found": the
   * invite or team is gone.
   */
  acceptInvite(invite: InviteRecord, actor: Actor, now: number): Promise<"joined" | "member" | "not_found">;
}

export interface TeamStore extends TeamManagementStore {
  /** Teams that any of the principals belongs to, ordered by slug. */
  listTeams(principals: string[]): Promise<Team[]>;
  /** The team when it exists and one of the principals is a member; otherwise null. */
  getTeam(slug: string, principals: string[]): Promise<Team | null>;
  /**
   * Whether any team is stored at the slug, whoever its members are. Principal-free:
   * only the personal-team fallback and account deletion call it, to tell "nothing here yet" from
   * "someone else's team", which getTeam deliberately does not distinguish.
   */
  teamExists(slug: string): Promise<boolean>;
  /** Adds a channel unless the team is at MAX_CHANNELS_PER_TEAM, checked atomically; the secret is already encrypted. */
  addChannel(slug: string, channel: Channel, encryptedSecret: string): Promise<AddChannelOutcome>;
  /** Deletes a channel unless a monitor still names it, checked atomically. */
  deleteChannel(slug: string, name: string): Promise<"deleted" | "not_found" | "in_use">;
  /** The encrypted secret of a channel, for the alert path. */
  channelSecret(slug: string, name: string): Promise<string | null>;
  /**
   * The alert path's routing read: the channels the team's monitor names, in
   * the monitor's order, with their type and encrypted secret (ciphertext
   * only; decryption happens at delivery). A channel the monitor names but the
   * team no longer has is left out. Null when the team or the monitor does not
   * exist. Principal-free and scoped by team: only the alert path calls it,
   * never a customer-facing handler.
   */
  monitorRoutes(slug: string, monitor: string): Promise<ChannelRoute[] | null>;
  /** Whether the team was deleted, for the alert path: false for a slug where nothing was ever stored. */
  teamDeleted(slug: string): Promise<boolean>;
  /**
   * Counts one test alert (POST /v1/teams/{team}/channels/{name}/test) against the team's fixed one-minute
   * window that holds `at` (TEST_SEND_WINDOW_MS): false, with nothing counted, when the team has already sent `max`
   * in that window. Checked atomically, so concurrent sends cannot pass the limit together.
   */
  takeTestSend(slug: string, at: number, max: number): Promise<boolean>;
  /**
   * Replaces the monitor set and increments the revision, only if the revision is
   * still `baseRevision`, every channel the monitors name still exists and the
   * team's current limit admits the set, all checked in the same write.
   *
   * `shared` holds the index entries of shared function declarations (compiler/declarations.ts) this set changes,
   * each with the version it was read at and its new declarations. They are written in the same transaction as
   * the monitors, each on condition that its version is unchanged, so two applies that read the same entry are
   * never both admitted: the later one returns `contended`. An entry is never deleted: one left with no
   * declarations stays as a tombstone whose version keeps increasing, so a version is never reused and a stale
   * apply cannot overwrite a later incarnation of the entry. The write also requires the index's backfill marker
   * (`unindexed` without it).
   */
  applyMonitors(
    slug: string,
    baseRevision: number,
    monitors: Monitor[],
    shared?: readonly SharedFunctions[],
  ): Promise<ApplyOutcome>;
  /**
   * The index entries of shared function declarations on these addresses, read consistently by key; an address
   * no team declares a function on comes back at version 0 with no declarations. Principal-free and never
   * returned to a client: the check reports only that another team declares a function, not which team.
   */
  sharedFunctions(keys: readonly AddressKey[]): Promise<SharedFunctions[]>;
  /** Whether the index of shared function declarations has been built from the monitors stored before it. */
  functionsIndexed(): Promise<boolean>;
  /**
   * One transaction: the team item (with claim_by, delete_at and live_tokens = 1, the invariant issueToken keeps),
   * the token item, the token's member item, the IP window counter (+1, only while below ipMax; item carries `ttl`)
   * and the unclaimed counter (+1, only while below cap).
   */
  createUnclaimedTeam(
    team: { slug: string; name: string; plan: string; limit: number; claimBy: number; deleteAt: number },
    token: TokenRecord,
    limits: { ipKey: string; ipMax: number; ipTtl: number; cap: number },
  ): Promise<"created" | "ip_limit" | "cap">;
  /**
   * One transaction, valid only while the team is live, its plan is "unclaimed" and `tokenId` is an unrevoked token of
   * this team (checked inside the transaction, so a concurrent revoke cannot slip past): add user:<person> as owner,
   * set created_by = person, set plan and limit, remove claim_by and delete_at, revoke every live token of the team
   * at `at` as revokeToken does, count the team toward `person`'s created teams (refusing at maxCreated), decrement the
   * unclaimed counter, and set the billing base and advance the billing version exactly as putTeam does.
   */
  claimTeam(
    slug: string,
    tokenId: string,
    person: string,
    to: { plan: string; limit: number | null },
    maxCreated: number,
    at: number,
  ): Promise<"claimed" | "not_found" | "limit">;
  /**
   * Live teams with plan "unclaimed" that are due at `now` (domain/unclaimed.ts isDue): delete_at <= now, or revision
   * 0 and created at least UNUSED_MS before now. At most `max`. A filtered scan.
   */
  dueUnclaimed(now: number, max: number): Promise<Team[]>;
  /**
   * The end state deleteTeam leaves (tombstone, members and channels removed), with no actor: valid only while the
   * plan is "unclaimed", the team is due at `now`, revision is `revision` and monitors are empty. Decrements the
   * unclaimed counter. The tombstone is marked, so pendingRemovals lists it until removalDone.
   */
  removeUnclaimedTeam(slug: string, revision: number, now: number): Promise<"removed" | "conflict">;
  /**
   * The teams removeUnclaimedTeam deleted that removalDone has not been called for, with the time of their tombstone.
   * No person can send their delete again, so this is how the sweep finds one that still holds alerts or tokens. A
   * filtered scan.
   */
  pendingRemovals(): Promise<{ slug: string; deletedAt: number }[]>;
  /** Nothing of a removed team is left to delete: pendingRemovals stops listing it. */
  removalDone(slug: string): Promise<void>;
}

/**
 * Bounds on the index entries of shared function declarations, so an apply's transaction stays inside DynamoDB's
 * limits: at most 100 items (the team item, the backfill marker and the entries) and 4 MB in all. An entry holds at
 * most MAX_SHARED_ENTRY_BYTES (sharedEntryBytes), far inside the 400 KB item limit, and one apply changes at most
 * MAX_SHARED_FUNCTION_ENTRIES_PER_APPLY of them: 48 × 64 KiB = 3 MiB, plus the worst-case team item
 * (TEAM_ITEM_WORST_CASE_BYTES, about 383 KiB), is under 4 MB with room to spare.
 */
export const MAX_SHARED_FUNCTION_ENTRIES_PER_APPLY = 48;
export const MAX_SHARED_ENTRY_BYTES = 64 * 1024;
/** DynamoDB's limit on the total size of one transaction. */
export const DYNAMODB_TRANSACTION_BYTES = 4 * 1024 * 1024;
/** The most one team's declarations may take in an entry (teamShareBytes): a quarter, like its 16 of 64 functions. */
export const MAX_TEAM_SHARE_BYTES = MAX_SHARED_ENTRY_BYTES / 4;
/**
 * The most the entries one apply writes may take together, by their actual sizes (sharedEntryBytes): the
 * transaction limit less the worst-case team item and a margin for the marker check and DynamoDB's own overhead.
 * The 64 KiB bound alone does not cover it, since an entry stored over that bound may still be written to shrink.
 */
export const MAX_SHARED_TRANSACTION_BYTES = DYNAMODB_TRANSACTION_BYTES - TEAM_ITEM_WORST_CASE_BYTES - 64 * 1024;

/**
 * Team provisioning. putTeam and addMember are not reachable over HTTP: shared teams come
 * from operations. createPersonalTeam is what the API calls for a person in no team.
 */
export interface TeamAdmin {
  /**
   * Creates the team, or updates its name, plan and limit. Refused with BillingManagedError while a live
   * subscription owns the team, since billing manages its plan, unless `force` is set. Every call also
   * advances the team's billing version in the same transaction, creating the billing item if there is none, so a
   * sync that read the old plan cannot commit over it. While no subscription owns the team live, the new plan and
   * limit also become the billing base, which a later sync of an ended owner restores.
   */
  putTeam(
    team: { slug: string; name: string; plan: string; limit: number | null },
    opts?: { force?: boolean },
  ): Promise<void>;
  addMember(slug: string, principal: string): Promise<void>;
  /**
   * Creates the team with `principal` as its only member, in one atomic write, only
   * when no team is stored at the slug. An existing team is left untouched.
   */
  createPersonalTeam(
    team: { slug: string; name: string; plan: string; limit: number | null },
    principal: string,
  ): Promise<"created" | "exists">;
}

/** What a plan id was issued for. Apply must match every field. */
export interface PlanRecord {
  id: string;
  caller: string;
  team: string;
  baseRevision: number;
  /** SHA-256 of listKey(monitors), hex. */
  listKey: string;
  /** Epoch milliseconds after which the plan is dead. */
  expiresAt: number;
}

export interface PlanStore {
  put(plan: PlanRecord): Promise<void>;
  /** The plan, or null when unknown or expired. */
  get(id: string, now: number): Promise<PlanRecord | null>;
}

/**
 * A single-use link to the page where a person adds an alert channel (src/mcp/connect.ts). It grants nothing by
 * itself: only the person who asked for it, signed in, may use it, and the channel is then added as that person.
 */
export interface ChannelLink {
  id: string;
  /** Who asked for the link. */
  identity: Identity;
  team: string;
  /** The channel to add. */
  name: string;
  type: ChannelType;
  /** Epoch milliseconds; DynamoDB keeps whole seconds. */
  expiresAt: number;
  /** The hash that ties the link to the browser that person signed in with; null until then. */
  session: string | null;
  spent: boolean;
}

/** How long a link works, and the page's sign-in with it. */
export const LINK_MINUTES = 15;

export interface LinkStore {
  put(link: ChannelLink): Promise<void>;
  /** The link, spent or not, read consistently; null when unknown or expired. */
  get(id: string, now: number): Promise<ChannelLink | null>;
  /** Ties the link to a browser, replacing an earlier one. Does nothing to a spent or unknown link. */
  bind(id: string, session: string): Promise<void>;
  /** Does nothing to an unknown link. */
  spend(id: string): Promise<void>;
}

export interface AlertSummary {
  lastAlertAt: string | null;
  alerts24h: number;
}

/** Alert history. An alert expires ALERT_RETENTION_DAYS after its own time (src/domain/alert-retention.ts). */
export interface AlertStore {
  /**
   * Alerts newest first, at most `limit`. `since` and `now` (default: the clock) are epoch milliseconds. Never returns
   * an alert more than ALERT_RETENTION_DAYS old at `now`, whether or not it has been deleted yet.
   */
  list(team: string, opts: { monitor?: string; since?: number; now?: number; limit: number }): Promise<Alert[]>;
  /**
   * Per monitor: the count in the 24 hours before `now`, and the latest alert time, which outlives the alert. That is
   * the later of the newest alert still kept under the monitor's name and the date recordLastAlert stored.
   */
  summary(team: string, monitors: string[], now: number): Promise<Map<string, AlertSummary>>;
  /**
   * Keeps the date of a monitor's latest alert for after the alert itself has expired. It only moves forward, so late
   * and repeated writes are safe.
   */
  recordLastAlert(team: string, monitor: string, at: string): Promise<void>;
  /** Drops the dates recordLastAlert stored for monitors that were deleted, or created under a name used before. */
  forgetLastAlerts(team: string, monitors: string[]): Promise<void>;
  /** Written by the alert path; not reachable over HTTP. Idempotent: recording the same alert again is a no-op. */
  record(team: string, alert: Alert): Promise<void>;
  /**
   * Deletes every alert of the team (its deletion, or its account's), those past the retention that still wait for the
   * table's TTL included, and every date recordLastAlert stored, which never expires; returns how many items. Safe to
   * repeat. Once `stop` answers true it ends after the page it is on, and leaves the rest for another call.
   */
  deleteAll(team: string, stop?: () => boolean): Promise<number>;
}

export interface TokenStore {
  /**
   * Stores a new token and adds its principal to the team, unless the team
   * already has `maxLive` unrevoked tokens; checked atomically. "gone": the team has been deleted.
   */
  issueToken(token: TokenRecord, maxLive: number): Promise<"created" | "limit" | "gone">;
  /**
   * The token by id, read consistently so a revocation is seen at once; null when unknown or when its team has been
   * deleted, so a token stops authenticating when the tombstone commits, whatever the revocation sweep has reached.
   */
  getToken(id: string): Promise<TokenRecord | null>;
  /** The team's unrevoked tokens (expired ones included until revoked), oldest first. */
  listTokens(team: string): Promise<TokenRecord[]>;
  /** Revokes the team's token and removes its principal from the team; not_found if it is not a live token of this team. */
  revokeToken(team: string, id: string, at: number): Promise<"revoked" | "not_found">;
}

/** A monitor the compiler left out of a snapshot (`monitor: null` for the whole team), and why. */
export interface CompileStatusError {
  monitor: string | null;
  reason: string;
}

/** The compiler's latest verdict on one team for one network: what it left out of the snapshot. */
export interface CompileStatus {
  /** The snapshot version that compile produced. */
  version: string;
  /** The team revision the compile read; `status` applies the errors only while the team is still at it. */
  revision: number;
  errors: CompileStatusError[];
  /**
   * Every monitor the compile left out, by name, and whether it left the whole team out, kept in full however many
   * errors the caps drop, so status never reports a left-out monitor as active. Absent on a record whose errors
   * were all kept; then the errors name them.
   */
  omitted?: string[];
  teamWide?: boolean;
  /**
   * When the compiler wrote this record for `version` (ISO 8601). Absent on records written before the compiler
   * recorded clean compiles too.
   */
  compiledAt?: string;
}

/** At most this many errors are kept per team, each reason cut to MAX_COMPILE_REASON characters. */
export const MAX_COMPILE_ERRORS = 200;
export const MAX_COMPILE_REASON = 1000;
/**
 * The most a stored record's errors take, in bytes of JSON: with the left-out monitors' names (bounded by the
 * monitor set, MAX_MONITOR_SET_BYTES) the item stays inside DynamoDB's 400 KB. Errors past it are dropped; the
 * names are not.
 */
export const MAX_COMPILE_ERROR_BYTES = 100 * 1024;

export interface CompileStatusStore {
  /**
   * The compiler's latest record for the team on the network (errors empty when it left nothing out), or null when
   * there is none: the team has not been compiled on the network since the compiler began recording clean compiles.
   */
  get(team: string, network: string): Promise<CompileStatus | null>;
  /**
   * Written by the compiler after each publish: every team in `statuses` gets that record, and every other
   * team's record for the network is removed. Errors past the caps are dropped.
   *
   * With a fence, the write is ordered by snapshot version instead (the compiler always passes one): every team in
   * `fence.teams` or `statuses` gets its record or a cleared marker, each written only where the stored record is
   * from an older version, or from the same version and the same or an older team revision; other teams' records
   * are removed when from the same or an older version. A run that writes late, after a newer version's statuses or
   * a same-version write from a newer team revision, changes nothing. Cleared markers read as no record.
   */
  replace(network: string, statuses: ReadonlyMap<string, CompileStatus>, fence?: CompileFence): Promise<void>;
}

/**
 * The version a compile-status write belongs to, and every team that version's run compiled, with the team revision
 * it read (src/compiler/lambda.ts). Writes are ordered by version, then by team revision: two runs can write for the
 * same version (a publish and a later repair), and the one that read the newer team revision wins. Equal version and
 * revision mean the same inputs, so that write may repeat.
 */
export interface CompileFence {
  version: string;
  teams: ReadonlyMap<string, number>;
}

/** A snapshot version's place in the order (v1 < v2 < ...), for fencing compile-status writes. */
export function versionNumber(version: string): number {
  const m = /^v([1-9][0-9]*)$/.exec(version);
  if (!m || !Number.isSafeInteger(Number(m[1])))
    throw new Error(`snapshot version ${JSON.stringify(version)} is invalid`);
  return Number(m[1]);
}

/** The record as stored: errors capped and reasons cut, every left-out monitor still named in `omitted`. */
export function cappedStatus(s: CompileStatus): CompileStatus {
  const errors: CompileStatusError[] = [];
  let bytes = 2;
  for (const e of s.errors.slice(0, MAX_COMPILE_ERRORS)) {
    const kept = {
      monitor: e.monitor,
      reason: e.reason.length > MAX_COMPILE_REASON ? `${e.reason.slice(0, MAX_COMPILE_REASON - 1)}…` : e.reason,
    };
    bytes += Buffer.byteLength(JSON.stringify(kept), "utf8") + 1;
    if (bytes > MAX_COMPILE_ERROR_BYTES) break;
    errors.push(kept);
  }
  const omitted = new Set(s.omitted ?? []);
  for (const e of s.errors) if (e.monitor !== null) omitted.add(e.monitor);
  return {
    version: s.version,
    revision: s.revision,
    errors,
    omitted: [...omitted].sort(),
    teamWide: s.teamWide === true || s.errors.some((e) => e.monitor === null),
    ...(s.compiledAt === undefined ? {} : { compiledAt: s.compiledAt }),
  };
}

/** The engine's latest status file for one network, as the status relay copied it (src/engine/relay.ts). */
export interface EngineStatusRecord {
  network: string;
  /** When the relay copied it, epoch ms. Freshness is judged from status.written_at, never from this. */
  relayedAt: number;
  status: EngineStatusFile;
}

export interface EngineStatusStore {
  /** The latest relayed status for the network, or null when none has been relayed. */
  get(network: string): Promise<EngineStatusRecord | null>;
  /** Written by the status relay only: replaces the network's record. */
  put(record: EngineStatusRecord): Promise<void>;
}

/** putTeam refused: a live subscription owns the team, so billing manages its plan. Nothing was written. */
export class BillingManagedError extends Error {
  constructor(readonly slug: string) {
    super(`team ${slug} has a live subscription; its plan is managed by billing (pass force to override)`);
  }
}

/** The result of a conditional attempt transition: the row as written, or as found when the condition failed. */
export type TransitionOutcome = { ok: true; attempt: Attempt } | { ok: false; attempt: Attempt | null };

/** One sync's writes, committed in one transaction. */
export interface SyncCommit {
  /** The billing version the sync read; the billing item is written as `decision.billing` on that condition. */
  expectedVersion: number;
  decision: Pick<SyncDecision, "billing" | "team" | "attempt" | "cleanup" | "fences">;
  now: number;
}

/**
 * Billing rows. Every write is conditional: the billing item on its version, an
 * attempt on the state the writer read, a cleanup row on its state. A writer that loses a condition reads again
 * and decides again; nothing here overwrites.
 */
export interface BillingStore {
  /** The billing item, or emptyBilling at version 0 when none is stored. */
  get(team: string): Promise<BillingRecord>;
  /** The billing item and the team's plan and limit, read together (null team: no such team). */
  syncState(team: string): Promise<{ billing: BillingRecord; team: { plan: string; limit: number | null } | null }>;
  getAttempt(team: string, id: string): Promise<Attempt | null>;
  /**
   * Stores the team's Stripe Customer id unless one is stored already, and returns the stored one: the given id,
   * or the one a concurrent request stored first. The id never changes once set.
   */
  setCustomer(team: string, customerId: string): Promise<string>;
  /**
   * The reservation transaction: the billing item's current_attempt_id becomes the new attempt, on condition that
   * the version is still `expectedVersion`; the current attempt, if any, must be terminal; and the attempt row is
   * written as `reserving`, on condition that it does not exist. "blocked": a live subscription owns the team, or
   * the current attempt is not terminal, so no reservation is allowed whatever the version. "conflict": the version
   * moved or the transaction lost a condition; read again. "gone": the team has been deleted (checked in the same
   * transaction, so no Checkout can start for a deleted team). Nothing is written unless "reserved".
   */
  reserve(attempt: NewAttempt, expectedVersion: number): Promise<"reserved" | "conflict" | "blocked" | "gone">;
  /**
   * A route, recovery or checkout.session.expired transition (ROUTE_TRANSITIONS), on condition that the state is
   * still `from`. Throws AttemptTransitionError for a transition outside that table.
   */
  transitionAttempt(
    team: string,
    id: string,
    from: AttemptState,
    to: AttemptState,
    fields: AttemptFields,
    now: number,
  ): Promise<TransitionOutcome>;
  /**
   * A sync's transaction: the billing item on its version, the team's plan and limit when they change, the attempt
   * transition (SYNC_TRANSITIONS) on the state read, each fenced attempt on the state read, and a new cleanup row on
   * its absence. "conflict": a condition failed and nothing was written. Throws AttemptTransitionError for a
   * transition outside SYNC_TRANSITIONS.
   */
  commitSync(team: string, commit: SyncCommit): Promise<"committed" | "conflict">;
  /**
   * Removes the billing email from the team's billing item (account deletion), with a versioned write that
   * keeps the Customer id; a no-op when there is no item or no email.
   */
  clearBillingEmail(team: string): Promise<void>;
  /** Removes a pending action the webhook has carried out, with a versioned write; a no-op if it is not pending. */
  completeAction(team: string, action: PendingAction): Promise<void>;
  getCleanup(subscriptionId: string): Promise<CleanupRow | null>;
  /** Every `open` cleanup row, for the sweeper. */
  openCleanups(): Promise<CleanupRow[]>;
  /**
   * The sweeper's continuation: the subscription id of the last row a sweep started when that sweep ran out of time
   * (null: none recorded). Scheduling only, not cleanup state: it never decides what a cleanup does, so it is
   * written last-writer-wins, unlike the versioned cleanup rows.
   */
  sweepCursor(): Promise<string | null>;
  setSweepCursor(subscriptionId: string | null): Promise<void>;
  /**
   * Records cleanup progress or moves its state (open -> open, open -> done, done -> open), on condition that the
   * state and version are still the ones read; every write advances the version, so a stale writer (one that read
   * the row before a reopen) loses and must read the row and the refunds again. Throws for any other move.
   */
  updateCleanup(
    subscriptionId: string,
    expected: { state: CleanupState; version: number },
    patch: CleanupPatch,
  ): Promise<"updated" | "conflict">;
}

/** Feedback submissions, with the per-team daily count that bounds them. */
export interface FeedbackStore {
  /**
   * Stores the submission and counts it against its team's UTC day, together: "limit" when the team has already sent
   * `maxPerDay` that day, and then nothing is written.
   */
  submit(record: FeedbackRecord, maxPerDay: number): Promise<"stored" | "limit">;
  /**
   * Stores a gap, with no expiry and no limit, then counts it against its team's UTC day: the gap's 1-based position
   * in that day, or `failed` with the error when the count could not be updated. The gap is stored either way. The
   * two writes are not one transaction, so a retried count can skip a position; the count only bounds email.
   */
  submitGap(record: FeedbackRecord): Promise<number | { failed: unknown }>;
  /**
   * Deletes the team's stored submissions (account deletion): those `submittedBy` sent, or every one when it
   * is null. The day counters are left to expire. Returns how many; safe to repeat.
   */
  deleteSubmissions(team: string, submittedBy: string | null): Promise<number>;
}

export interface Stores {
  feedback: FeedbackStore;
  teams: TeamStore & TeamAdmin;
  billing: BillingStore;
  tokens: TokenStore;
  plans: PlanStore;
  links: LinkStore;
  alerts: AlertStore;
  compileStatus: CompileStatusStore;
  engineStatus: EngineStatusStore;
}
