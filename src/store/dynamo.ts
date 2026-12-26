// DynamoDB stores. Three tables:
//
// teams   pk (S), sk (S); GSI "by-principal" on gsi1pk (S), gsi1sk (S)
//   Team item     pk=TEAM#<slug> sk=TEAM: slug, name, plan, limit (N or NULL),
//                 revision (N), monitors (S, JSON of the normalised set),
//                 channels (M: name -> { type, secret }), secret encrypted.
//                 Team management adds created_by (S), deleted_at (N, set on delete: the item stays
//                 as a tombstone with no monitors or channels, so the slug is never reused), removal_pending (BOOL, on
//                 a swept unclaimed team's tombstone while its alerts and tokens may not all be gone), members_version (N,
//                 advanced by every role change and removal, each conditional on it) and invites_version (N, the
//                 same for invite creation, which keeps the open-invite cap).
//                 An unclaimed team (src/domain/unclaimed.ts) is created in one transaction with its sign-up token
//                 (token item, member item, live_tokens = 1) and the two sign-up counters below, and has claim_by and
//                 delete_at (N, epoch ms) and no created_by. Its claim removes claim_by and delete_at, sets created_by,
//                 plan and limit, adds the person's owner member item, advances members_version, counts the team in
//                 the person's creator item and revokes every live token of the team (live_tokens = 0), in one
//                 transaction conditional on the plan and on those tokens being live.
//   Member item   pk=TEAM#<slug> sk=MEMBER#<principal>, gsi1pk=<principal>, gsi1sk=<slug>; role (S), label (S or
//                 NULL) and added_at (N) once team management writes it. A member with no role is an owner.
//   Invite item   pk=TEAM#<slug> sk=INVITE#<id>: id, team, role, label, secret_hash, created_by, created_at,
//                 expires_at. Its lookup pk=INVITE#<id> sk=INVITE: team, written and deleted in the same transaction.
//   Creator item  pk=CREATOR#<user id> sk=TEAMS: teams (N), the creator's live teams, kept with create and delete.
//   Sign-up IP    pk=SIGNUP#ip#<ip key> sk=COUNT: count (N, sign-ups from one IP in one fixed window, a UTC day by
//                 default; the key is signupWindow's), ttl (one window after the window ends). A sign-up adds one on condition that count is
//                 under the limit, in the transaction that creates the team.
//   Unclaimed     pk=SIGNUP#unclaimed sk=COUNT: count (N, live unclaimed teams). A sign-up adds one on condition that
//                 it is under the cap; a claim, or the removal of an unclaimed team, takes one off in its transaction.
//   Token item    pk=TOKEN#<id> sk=TOKEN: id, team, name, secret_hash, created_by,
//                 created_at, expires_at, revoked_at (N, epoch ms; absent until
//                 revoked). A live token also has a member item for "token:<id>" on
//                 its team, and the team item counts live tokens in live_tokens, so
//                 issue and revoke are one transaction each that keeps all three in step.
//   Compile item  pk=COMPILE#<network> sk=TEAM#<slug>: version, revision (N), errors (S, JSON of
//                 [{ monitor, reason }], capped), omitted (S, JSON of every left-out monitor's name),
//                 team_wide (BOOL). Written only by the compiler Lambda, whose role may touch
//                 no other key (infra/lambda.tf), for each team it left monitors out of; read by
//                 status. Its own partition per network, so the compiler lists and replaces them.
//   Rejections    pk=COMPILE#<network> sk=REJECTIONS: rejections (S, JSON of the engine rejections the
//                 compiler remembers, compiler/rejections.ts), status_version (S, the version whose compile
//                 items are known written), rev (N, every write conditional on the revision it read).
//                 Written and read only by the compiler; the compile item replace above leaves it alone.
//   Engine item   pk=ENGINE#<network> sk=STATUS: status (S, JSON of the engine's status file, parsed and
//                 checked, src/engine/status-file.ts), written_at (S, the file's), relayed_at (N, epoch ms).
//                 Written only by the status relay Lambda, whose role may touch no other key (infra/status.tf),
//                 once a minute; read by status.
//   Functions item pk=FUNCTIONS#<network>#<address> sk=FUNCTIONS: network, address, version (N),
//                 declarations (S, JSON of { "<signature> <params>": { text, teams } }). The index of every
//                 team's function declarations on one address (compiler/declarations.ts, SharedFunctions),
//                 read by key at plan and apply and written by apply in the same transaction as the team
//                 item, on condition that its version is unchanged. Never deleted: an entry left
//                 with no declarations stays as a tombstone, so versions are never reused.
//   Index marker  pk=FUNCTIONS sk=INDEXED: written last by scripts/index-functions.ts; apply's
//                 transaction requires it, so no declaration changes before the index is built.
//   Build lock    pk=FUNCTIONS sk=BUILDING: run (S). Held by the one index build running; each of
//                 its writes requires it and the marker's absence.
//   Billing item pk=BILLING#<slug> sk=STRIPE: team, customer_id, owner_subscription_id, owner_status, plan,
//                 base_plan, base_limit, current_period_end, cancels_at, billing_email, current_attempt_id,
//                 version (N).
//                 Every write sets version + 1 on condition that it is the version the writer read.
//   Attempt item  pk=BILLING#<slug> sk=ATTEMPT#<id>: team, id, state, plan, request (S, JSON of the frozen
//                 Checkout Session parameters), session_id, url, expires_at, subscription_id, reserved_at,
//                 created_by, updated_at, ttl (N, epoch seconds, the table's TTL attribute; set 90 days after
//                 a terminal state). Every transition is conditional on the state the writer read.
//   Cleanup item  pk=BILLING_CLEANUP sk=<subscription id>: team, attempt_id, invoice_id, payment_intent_id,
//                 amount, canceled, refund_ids (L), refunded, state (open|done|needs_operator), failures, last_error,
//                 created_at, reopened_at. One partition, so the cleanup sweeper finds every open row.
//   Sweep cursor  pk=BILLING_CLEANUP sk=#sweep-cursor: after (the subscription id the sweeper continues after, or
//                 absent). No state attribute, so openCleanups' filter never lists it; "#" sorts before "sub_".
//   Feedback day  pk=FEEDBACK#<slug> sk=DAY#<YYYY-MM-DD>: count (N, submissions that UTC day), ttl (two days after the
//                 day starts). Each submission adds one on condition that count is under MAX_FEEDBACK_PER_DAY.
//   Feedback item pk=FEEDBACK#<slug> sk=SUBMISSION#<ISO time>#<id>: id, team, type, message, context (M), submitted_by,
//                 email, created_at (N, epoch ms), ttl (FEEDBACK_RETENTION_DAYS after created_at). Written with the
//                 day item in one transaction; read only by an operator. A gap (type gap) has no ttl and no day item.
//   Gap day       pk=FEEDBACK#<slug> sk=GAPDAY#<YYYY-MM-DD>: count (N, gaps that UTC day), ttl (two days after the day
//                 starts). Added to after the gap is stored, unconditionally; it only bounds email (MAX_GAP_EMAILS_PER_DAY).
//   Test sends    pk=TESTSEND#<slug> sk=WINDOW#<epoch minute>: count (N, test alerts the team sent in that minute),
//                 ttl (an hour after the minute ends). Each send adds one on condition that count is under the
//                 limit (MAX_TEST_SENDS_PER_MINUTE).
//   One item holds the whole monitor set and its channels, so apply is a single
//   conditional write on the revision that also requires every channel the new
//   set names to still exist, and a channel delete is a conditional write that
//   requires the revision it checked to be unchanged.
//
// plans   pk=plan_id (S): caller, team, base_revision, list_key, expires_at (N, epoch
//         seconds, the table's TTL attribute). TTL deletion is lazy, so reads also
//         compare expires_at with the clock.
//         Channel links share the table under plan_id = link#<id>: identity, team, name,
//         type, session, spent, expires_at. They have no list_key, so no plan read
//         returns one.
//
// alerts  pk=team (S), sk (S); GSI "by-monitor" on team_monitor (S), sk.
//   Alert item    team=<slug> sk=<ISO time>#<id>, team_monitor, the alert's fields and expires_at (N, epoch seconds,
//                 the table's TTL attribute, ALERT_RETENTION_DAYS after the alert's own time). Written by the alert
//                 path; read newest first by status and alerts, never past that age: TTL deletion can lag by days.
//   Last alert    team=last#<slug> sk=<monitor>: last_alert_at (S, ISO). The date of a monitor's latest alert, which
//                 status shows after the alert has expired. No expires_at, so it stays until it is removed, and no
//                 team_monitor, so the index does not hold it. "#" is in no slug, so the partition is no team's and
//                 no read of alerts returns one.
//                 PUT monitors removes the dates of the monitors it deletes, and of those it creates. Four things
//                 leave the date of a deleted monitor behind, unseen until a monitor of that name is created, which
//                 removes it:
//                 - PUT monitors failed to remove it (logged).
//                 - The router wrote it just after: it had looked the monitor up before the delete. Closing that
//                   takes either a transaction with a condition on the team item, which can make an apply fail with a
//                   conflict while alerts arrive, or a second look and a delete, which adds a read for every date
//                   written and a right to delete (on "last#" partitions only) to the alert path. Neither is worth a
//                   monitor's name and a time.
//                 - scripts/seed-last-alerts.ts wrote it just after, and its own removal was refused or never ran.
//                 - The sweeper of unclaimed teams, which empties a team through this store and not through the API.
//                   Its slug is never used again, so nothing removes that date.
import { randomUUID } from "node:crypto";
import {
  ConditionalCheckFailedException,
  TransactionCanceledException,
  DynamoDBClient,
  type DynamoDBClientConfig,
  type AttributeValue,
} from "@aws-sdk/client-dynamodb";
import {
  BatchGetCommand,
  BatchWriteCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactGetCommand,
  TransactWriteCommand,
  UpdateCommand,
  type QueryCommandInput,
  type UpdateCommandInput,
} from "@aws-sdk/lib-dynamodb";
import { unmarshall } from "@aws-sdk/util-dynamodb";
import {
  assertChannelFields,
  assertTeamFields,
  MAX_CHANNELS_PER_TEAM,
  MAX_MONITOR_SET_BYTES,
} from "../domain/limits.js";
import {
  INVITE_ID,
  isLastOwner,
  isMemberOf,
  isOwner,
  mayRemove,
  type Actor,
  type InviteRecord,
  type MemberRecord,
  type Role,
} from "../domain/teams.js";
import { TOKEN_ID, tokenPrincipal, type TokenRecord } from "../domain/tokens.js";
import { UNCLAIMED_PLAN } from "../domain/plans.js";
import { DELETE_MS, UNUSED_MS } from "../domain/unclaimed.js";
import { userPrincipal } from "../auth/verifier.js";
import {
  functionAddresses,
  mergeStoredFunctions,
  type AddressKey,
  type SharedFunctions,
} from "../compiler/declarations.js";
import {
  RejectionConflict,
  type EngineRejection,
  type RejectionState,
  type RejectionStore,
} from "../compiler/rejections.js";
import { alertExpiresAt, laterDate, oldestKeptAlert } from "../domain/alert-retention.js";
import type { Alert, Channel, ChannelType, Monitor, Team } from "../domain/types.js";
import {
  ATTEMPT_ID,
  AttemptTransitionError,
  cleanupMayMove,
  emptyBilling,
  isLive,
  isTerminal,
  routeMayTransition,
  sameAction,
  TERMINAL_STATES,
  syncMayTransition,
  transitioned,
  type Attempt,
  type AttemptFields,
  type AttemptState,
  type BillingRecord,
  type CleanupPatch,
  type CleanupRow,
  type CleanupState,
  type NewAttempt,
  type PendingAction,
} from "../domain/billing.js";
import { FEEDBACK_RETENTION_DAYS, feedbackDay, type FeedbackRecord } from "../domain/feedback.js";
import type { EngineStatusFile } from "../engine/status-file.js";
import {
  BillingManagedError,
  cappedStatus,
  TEST_SEND_WINDOW_MS,
  versionNumber,
  type BillingStore,
  type FeedbackStore,
  type SyncCommit,
  type TransitionOutcome,
  type CompileFence,
  type CompileStatus,
  type CompileStatusError,
  type CompileStatusStore,
  type EngineStatusRecord,
  type EngineStatusStore,
  type AddChannelOutcome,
  type AlertStore,
  type AlertSummary,
  type ApplyOutcome,
  type ChannelLink,
  type ChannelRoute,
  type LinkStore,
  type PlanRecord,
  type PlanStore,
  type Stores,
  type TeamAdmin,
  type TeamStore,
  type TokenStore,
  MAX_SHARED_FUNCTION_ENTRIES_PER_APPLY,
} from "./types.js";

export interface DynamoTables {
  teams: string;
  plans: string;
  alerts: string;
}

const DAY = 24 * 3600_000;
const TEAM_SK = "TEAM";
const teamPk = (slug: string) => `TEAM#${slug}`;
const memberSk = (principal: string) => `MEMBER#${principal}`;
const inviteSk = (id: string) => `INVITE#${id}`;
const invitePk = (id: string) => `INVITE#${id}`;
const INVITE_SK = "INVITE";
const creatorPk = (userId: string) => `CREATOR#${userId}`;
const CREATOR_SK = "TEAMS";
const SIGNUP_SK = "COUNT";
const signupIpPk = (ipKey: string) => `SIGNUP#ip#${ipKey}`;
const UNCLAIMED_COUNT = { pk: "SIGNUP#unclaimed", sk: SIGNUP_SK };
/**
 * domain/unclaimed.ts isDue for a live unclaimed team item: past delete_at, or at revision 0 and created (delete_at -
 * DELETE_MS) at least UNUSED_MS ago. Its values come from dueValues.
 */
const DUE = "(delete_at <= :now OR (revision = :zero AND delete_at <= :unused))";
const dueValues = (now: number) => ({ ":now": now, ":zero": 0, ":unused": now - UNUSED_MS + DELETE_MS });
/** Expired invites one invite creation also removes, so its transaction stays well inside 100 items. */
const EXPIRED_INVITES_PER_CREATE = 20;
/** Attempts at a membership or invite write whose optimistic version moved under it. */
const VERSION_ATTEMPTS = 5;
const billingPk = (slug: string) => `BILLING#${slug}`;
const BILLING_SK = "STRIPE";
const attemptSk = (id: string) => `ATTEMPT#${id}`;
const CLEANUP_PK = "BILLING_CLEANUP";
const feedbackPk = (slug: string) => `FEEDBACK#${slug}`;
/** A feedback submission item, without the ttl a non-gap submission adds. */
const feedbackItem = (r: FeedbackRecord) => ({
  pk: feedbackPk(r.team),
  sk: `SUBMISSION#${new Date(r.createdAt).toISOString()}#${r.id}`,
  id: r.id,
  team: r.team,
  type: r.type,
  message: r.message,
  context: r.context,
  submitted_by: r.submittedBy,
  email: r.email,
  created_at: r.createdAt,
});
/** A feedback day counter only matters for its own day; it goes two days after the day starts (epoch seconds). */
const dayCounterTtl = (day: string) => Math.floor((Date.parse(day) + 2 * DAY) / 1000);
const SWEEP_CURSOR_SK = "#sweep-cursor";
const testSendPk = (slug: string) => `TESTSEND#${slug}`;

interface TeamItem {
  pk: string;
  sk: string;
  slug: string;
  name: string;
  plan: string;
  limit: number | null;
  revision: number;
  monitors: string;
  channels: Record<string, { type: ChannelType; secret: string }>;
  /** Set when the team was deleted; the item stays as a tombstone so the slug is never reused. */
  deleted_at?: number;
  /** The user id of the person who created the team through POST /v1/teams. */
  created_by?: string;
  /** Advanced by every role change and removal, which are conditional on it, so "keeps an owner" holds. */
  members_version?: number;
  /** Advanced by every invite creation, which is conditional on it, so the open-invite cap holds. */
  invites_version?: number;
  /** Epoch ms; set only while the team is unclaimed, removed by its claim. */
  claim_by?: number;
  delete_at?: number;
  /** On the tombstone of a swept unclaimed team while its alerts and tokens may not all be gone. */
  removal_pending?: true;
}

interface MemberItem {
  sk: string;
  role?: Role;
  label?: string | null;
  added_at?: number;
}
interface InviteItem {
  id: string;
  team: string;
  role: Role;
  label: string | null;
  secret_hash: string;
  created_by: string;
  created_at: number;
  expires_at: number;
}
const toMember = (i: MemberItem): MemberRecord => ({
  principal: String(i.sk).slice("MEMBER#".length),
  role: i.role ?? null,
  label: i.label ?? null,
  addedAt: i.added_at ?? null,
});
const toInvite = (i: InviteItem): InviteRecord => ({
  id: i.id,
  team: i.team,
  role: i.role,
  label: i.label ?? null,
  secretHash: i.secret_hash,
  createdBy: i.created_by,
  createdAt: i.created_at,
  expiresAt: i.expires_at,
});
/** A condition that the item's numeric `attr` is still `value`, where an absent attribute reads as 0. */
const versionAt = (attr: string, value: number) =>
  value === 0 ? `(attribute_not_exists(${attr}) OR ${attr} = :${attr})` : `${attr} = :${attr}`;
const live = (t: TeamItem | null): t is TeamItem => t !== null && t.deleted_at === undefined;

const toTeam = (i: TeamItem): Team => ({
  slug: i.slug,
  name: i.name,
  plan: i.plan,
  limit: i.limit ?? null,
  revision: i.revision,
  monitors: JSON.parse(i.monitors) as Monitor[],
  channels: Object.entries(i.channels ?? {})
    .map(([name, c]) => ({ name, type: c.type }))
    .sort((a, b) => a.name.localeCompare(b.name)),
  ...(i.claim_by === undefined ? {} : { claimBy: i.claim_by }),
  ...(i.delete_at === undefined ? {} : { deleteAt: i.delete_at }),
});

export function documentClient(config: DynamoDBClientConfig = {}): DynamoDBDocumentClient {
  return DynamoDBDocumentClient.from(new DynamoDBClient(config), {
    marshallOptions: { removeUndefinedValues: true },
  });
}

export class DynamoTeamStore implements TeamStore, TeamAdmin {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly sleep: (ms: number) => Promise<void> = realSleep,
  ) {}

  private async read(
    slug: string,
  ): Promise<{ team: TeamItem | null; members: string[]; memberItems: MemberItem[]; invites: InviteItem[] }> {
    const items: Record<string, any>[] = [];
    let start: Record<string, any> | undefined;
    do {
      const r = await this.db.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: { ":pk": teamPk(slug) },
          ConsistentRead: true,
          ExclusiveStartKey: start,
        }),
      );
      items.push(...(r.Items ?? []));
      start = r.LastEvaluatedKey;
    } while (start);
    const team = (items.find((i) => i.sk === TEAM_SK) as TeamItem | undefined) ?? null;
    const memberItems = items.filter((i) => String(i.sk).startsWith("MEMBER#")) as MemberItem[];
    const members = memberItems.map((i) => String(i.sk).slice(7));
    const invites = items.filter((i) => String(i.sk).startsWith("INVITE#")) as InviteItem[];
    return { team, members, memberItems, invites };
  }

  async createTeam(
    t: { slug: string; name: string; plan: string; limit: number | null },
    owner: string,
    creator: string,
    maxCreated: number,
    at: number,
  ): Promise<"created" | "exists" | "limit"> {
    assertTeamFields(t);
    const { slug, name, plan, limit } = t;
    try {
      await transactWithRetry(this.db, this.sleep, {
        TransactItems: [
          {
            Put: {
              TableName: this.table,
              Item: {
                pk: teamPk(slug),
                sk: TEAM_SK,
                slug,
                name,
                plan,
                limit,
                revision: 0,
                monitors: "[]",
                channels: {},
                created_by: creator,
              },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
          {
            Put: {
              TableName: this.table,
              Item: {
                pk: teamPk(slug),
                sk: memberSk(owner),
                gsi1pk: owner,
                gsi1sk: slug,
                role: "owner",
                label: null,
                added_at: at,
              },
            },
          },
          {
            Update: {
              TableName: this.table,
              Key: { pk: creatorPk(creator), sk: CREATOR_SK },
              UpdateExpression: "SET teams = if_not_exists(teams, :zero) + :one",
              ConditionExpression: "attribute_not_exists(teams) OR teams < :max",
              ExpressionAttributeValues: { ":zero": 0, ":one": 1, ":max": maxCreated },
            },
          },
        ],
      });
      return "created";
    } catch (e) {
      const reasons = cancellationReasons(e);
      if (reasons[0]?.Code === "ConditionalCheckFailed") return "exists";
      if (reasons[2]?.Code === "ConditionalCheckFailed") return "limit";
      throw e;
    }
  }

  /** Every item in the team's partition under `prefix`, read consistently and across pages. */
  private async queryPrefix(slug: string, prefix: string): Promise<Record<string, any>[]> {
    const items: Record<string, any>[] = [];
    let start: Record<string, any> | undefined;
    do {
      const r = await this.db.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: { ":pk": teamPk(slug), ":prefix": prefix },
          ConsistentRead: true,
          ExclusiveStartKey: start,
        }),
      );
      items.push(...(r.Items ?? []));
      start = r.LastEvaluatedKey;
    } while (start);
    return items;
  }

  /**
   * The snapshot a membership-dependent write is fenced on. The team item, with its versions, is read before the
   * members (and invites) it fences: a change landing between the reads advances the version past the one read, so
   * the write's condition fails and the caller reads again, rather than committing a newer member list under an
   * older version.
   */
  private async snapshot(
    slug: string,
    withInvites = false,
  ): Promise<{ team: TeamItem | null; members: MemberRecord[]; invites: InviteItem[]; mv: number; iv: number }> {
    const team = await this.teamItem(slug);
    const members = (await this.queryPrefix(slug, "MEMBER#"))
      .map((i) => toMember(i as MemberItem))
      .filter((m) => !m.principal.startsWith("token:"));
    const invites = withInvites ? ((await this.queryPrefix(slug, "INVITE#")) as InviteItem[]) : [];
    return { team, members, invites, mv: team?.members_version ?? 0, iv: team?.invites_version ?? 0 };
  }

  /** The condition that the team is live and its membership is still at `mv`, for a write on the team item. */
  private static liveAt(mv: number) {
    return {
      condition: `attribute_exists(pk) AND attribute_not_exists(deleted_at) AND ${versionAt("members_version", mv)}`,
      values: { ":members_version": mv } as Record<string, unknown>,
    };
  }

  /**
   * Runs a membership-fenced write: takes a snapshot, lets `decide` refuse from it (the authorization included), and
   * commits `items` on condition that the snapshot still holds. After a lost condition it reads and decides again,
   * so a refusal reflects the membership the write would have committed against. `cancelled` maps a cancellation
   * to an answer, or null to retry it.
   */
  private async fenced<R extends string>(
    slug: string,
    opts: {
      withInvites?: boolean;
      decide: (s: Awaited<ReturnType<DynamoTeamStore["snapshot"]>>) => R | null;
      items: (s: Awaited<ReturnType<DynamoTeamStore["snapshot"]>>) => any[];
      cancelled?: (reasons: ReturnType<typeof cancellationReasons>) => R | null;
    },
  ): Promise<R | "done" | "not_found"> {
    for (let attempt = 1; ; attempt++) {
      const s = await this.snapshot(slug, opts.withInvites);
      if (!live(s.team)) return "not_found";
      const refusal = opts.decide(s);
      if (refusal) return refusal;
      try {
        await transactWithRetry(this.db, this.sleep, { TransactItems: opts.items(s) });
        return "done";
      } catch (e) {
        const answer = opts.cancelled?.(cancellationReasons(e)) ?? null;
        if (answer) return answer;
        if (attempt < VERSION_ATTEMPTS && lostCondition(e)) continue;
        throw e;
      }
    }
  }

  async renameTeam(slug: string, name: string, actor: Actor): Promise<"renamed" | "forbidden" | "not_found"> {
    assertTeamFields({ slug, name, plan: "x", limit: null });
    const r = await this.fenced<"forbidden">(slug, {
      decide: (s) => (isOwner(s.members, actor) ? null : "forbidden"),
      items: (s) => {
        const fence = DynamoTeamStore.liveAt(s.mv);
        return [
          {
            Update: {
              TableName: this.table,
              Key: { pk: teamPk(slug), sk: TEAM_SK },
              UpdateExpression: "SET #name = :name",
              ConditionExpression: fence.condition,
              ExpressionAttributeNames: { "#name": "name" },
              ExpressionAttributeValues: { ...fence.values, ":name": name },
            },
          },
        ];
      },
    });
    return r === "done" ? "renamed" : r;
  }

  async deleteTeam(
    slug: string,
    revision: number,
    billingVersion: number,
    actor: Actor,
    opts: { forget?: boolean; onlyMember?: string } = {},
  ): Promise<"deleted" | "conflict" | "forbidden"> {
    const s = await this.snapshot(slug);
    const team = s.team;
    if (!live(team)) return "conflict";
    if (!isOwner(s.members, actor)) return "forbidden";
    // Someone who joins after this snapshot advances members_version, which the tombstone is conditional on.
    if (opts.onlyMember !== undefined && s.members.some((m) => m.principal !== opts.onlyMember)) return "conflict";
    const billing = versionCondition(billingVersion);
    const fence = DynamoTeamStore.liveAt(s.mv);
    // Account deletion keeps no name or creator on the tombstone: the slug and deleted_at hold it.
    const forget = opts.forget ? " REMOVE #name, created_by" : "";
    try {
      await transactWithRetry(this.db, this.sleep, {
        TransactItems: [
          {
            // The tombstone: no monitors, channels or secrets, and a new revision, so an apply planned before the
            // delete fails its revision condition. Conditional on the membership the actor was found to own it at.
            Update: {
              TableName: this.table,
              Key: { pk: teamPk(slug), sk: TEAM_SK },
              UpdateExpression: `SET deleted_at = :at, revision = :next, monitors = :empty, channels = :none${forget}`,
              ConditionExpression: `${fence.condition} AND revision = :rev AND monitors = :empty`,
              ...(opts.forget ? { ExpressionAttributeNames: { "#name": "name" } } : {}),
              ExpressionAttributeValues: {
                ...fence.values,
                ":at": Date.now(),
                ":next": revision + 1,
                ":rev": revision,
                ":empty": "[]",
                ":none": {},
              },
            },
          },
          // A subscription or upgrade attempt that moved since the caller checked it moves the billing version.
          // The tombstone moves it too, so a sync that read the state before it loses its condition, reads again and
          // finds no team. An account deletion drops the billing email here, as a sync may have written it back.
          // A reservation after this commits is refused by its own check of the tombstone (DynamoBillingStore).
          billingVersion === 0
            ? { ConditionCheck: { TableName: this.table, Key: { pk: billingPk(slug), sk: BILLING_SK }, ...billing } }
            : {
                Update: {
                  TableName: this.table,
                  Key: { pk: billingPk(slug), sk: BILLING_SK },
                  UpdateExpression: `SET version = :next${opts.forget ? " REMOVE billing_email" : ""}`,
                  ConditionExpression: billing.ConditionExpression,
                  ExpressionAttributeValues: { ...billing.ExpressionAttributeValues, ":next": billingVersion + 1 },
                },
              },
          ...(team.created_by
            ? [
                {
                  Update: {
                    TableName: this.table,
                    Key: { pk: creatorPk(team.created_by), sk: CREATOR_SK },
                    UpdateExpression: "SET teams = teams - :one",
                    ConditionExpression: "teams > :zero",
                    ExpressionAttributeValues: { ":one": 1, ":zero": 0 },
                  },
                },
              ]
            : []),
        ],
      });
    } catch (e) {
      if (lostCondition(e)) return "conflict";
      throw e;
    }
    return "deleted";
  }

  async deletedTeams(principal: string, slugs: string[] = []): Promise<string[]> {
    const found = new Set([...(await this.slugsOf([principal])), ...slugs]);
    return (await this.teamItems([...found])).filter((t) => t.deleted_at !== undefined).map((t) => t.slug);
  }

  async clearDeletedTeam(slug: string, last?: string): Promise<void> {
    const { team, memberItems, invites } = await this.read(slug);
    if (team !== null && !live(team)) {
      const remove = (keys: Record<string, unknown>[]) => deleteKeys(this.db, this.sleep, this.table, keys);
      // The lookup goes before the invite it belongs to, so a retry still finds what is left of the pair.
      await remove(invites.map((i) => ({ pk: invitePk(i.id), sk: INVITE_SK })));
      await remove(invites.map((i) => ({ pk: teamPk(slug), sk: inviteSk(i.id) })));
      // Team tokens are not members here: revoking a token deletes its member item, and listTokens finds the
      // tokens still to revoke by those items.
      const members = memberItems.map((m) => String(m.sk)).filter((sk) => !sk.startsWith("MEMBER#token:"));
      const mine = last === undefined ? [] : members.filter((sk) => sk === memberSk(last));
      await remove(members.filter((sk) => !mine.includes(sk)).map((sk) => ({ pk: teamPk(slug), sk })));
      await remove(mine.map((sk) => ({ pk: teamPk(slug), sk })));
    }
  }

  /** Takes one off the live unclaimed teams, in the transaction of a claim or a removal. */
  private unclaimedCountDown() {
    return {
      Update: {
        TableName: this.table,
        Key: UNCLAIMED_COUNT,
        UpdateExpression: "SET #n = #n - :one",
        ConditionExpression: "#n > :zero",
        ExpressionAttributeNames: { "#n": "count" },
        ExpressionAttributeValues: { ":one": 1, ":zero": 0 },
      },
    };
  }

  async createUnclaimedTeam(
    t: { slug: string; name: string; plan: string; limit: number; claimBy: number; deleteAt: number },
    token: TokenRecord,
    limits: { ipKey: string; ipMax: number; ipTtl: number; cap: number },
  ): Promise<"created" | "ip_limit" | "cap"> {
    assertTeamFields(t);
    const principal = tokenPrincipal(token.id);
    try {
      await transactWithRetry(this.db, this.sleep, {
        TransactItems: [
          {
            Put: {
              TableName: this.table,
              Item: {
                pk: teamPk(t.slug),
                sk: TEAM_SK,
                slug: t.slug,
                name: t.name,
                plan: t.plan,
                limit: t.limit,
                revision: 0,
                monitors: "[]",
                channels: {},
                claim_by: t.claimBy,
                delete_at: t.deleteAt,
                live_tokens: 1,
              },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
          {
            Put: {
              TableName: this.table,
              Item: { pk: tokenPk(token.id), sk: TOKEN_SK, ...tokenItem(token) },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
          {
            Put: {
              TableName: this.table,
              Item: { pk: teamPk(t.slug), sk: memberSk(principal), gsi1pk: principal, gsi1sk: t.slug },
            },
          },
          {
            Update: {
              TableName: this.table,
              Key: { pk: signupIpPk(limits.ipKey), sk: SIGNUP_SK },
              UpdateExpression: "ADD #n :one SET #ttl = :ttl",
              ConditionExpression: "attribute_not_exists(#n) OR #n < :max",
              ExpressionAttributeNames: { "#n": "count", "#ttl": "ttl" },
              ExpressionAttributeValues: { ":one": 1, ":max": limits.ipMax, ":ttl": limits.ipTtl },
            },
          },
          {
            Update: {
              TableName: this.table,
              Key: UNCLAIMED_COUNT,
              UpdateExpression: "ADD #n :one",
              ConditionExpression: "attribute_not_exists(#n) OR #n < :max",
              ExpressionAttributeNames: { "#n": "count" },
              ExpressionAttributeValues: { ":one": 1, ":max": limits.cap },
            },
          },
        ],
      });
      return "created";
    } catch (e) {
      // A taken slug or token id (random, 128 bits each) is a fault, not an answer.
      const reasons = cancellationReasons(e);
      if (reasons[3]?.Code === "ConditionalCheckFailed") return "ip_limit";
      if (reasons[4]?.Code === "ConditionalCheckFailed") return "cap";
      throw e;
    }
  }

  async claimTeam(
    slug: string,
    tokenId: string,
    person: string,
    to: { plan: string; limit: number | null },
    maxCreated: number,
    at: number,
  ): Promise<"claimed" | "not_found" | "limit"> {
    // A key must stay within DynamoDB's limits; no real token has another shape.
    if (!TOKEN_ID.test(tokenId)) return "not_found";
    const owner = userPrincipal(person);
    const tokenPrefix = memberSk(tokenPrincipal(""));
    for (let attempt = 1; ; attempt++) {
      const b = await this.billingOf(slug);
      // Every live token of the team. Sign-up gives it one, and only a person can issue more, so there is one; up to 47
      // fit in the transaction beside the five other writes (two writes each, 100 in all).
      const tokens = (await this.queryPrefix(slug, tokenPrefix)).map((i) => String(i.sk).slice(tokenPrefix.length));
      if (!tokens.includes(tokenId)) return "not_found";
      try {
        await transactWithRetry(this.db, this.sleep, {
          TransactItems: [
            {
              Update: {
                TableName: this.table,
                Key: { pk: teamPk(slug), sk: TEAM_SK },
                UpdateExpression:
                  "SET #plan = :plan, #limit = :limit, created_by = :person, live_tokens = :zero, " +
                  "members_version = if_not_exists(members_version, :zero) + :one REMOVE claim_by, delete_at",
                // Before delete_at, so a claim cannot commit after the sweep has listed the team. With exactly the live
                // tokens read above, so none issued since is left out.
                ConditionExpression:
                  "attribute_not_exists(deleted_at) AND #plan = :unclaimed AND delete_at > :at AND live_tokens = :live",
                ExpressionAttributeNames: { "#plan": "plan", "#limit": "limit" },
                ExpressionAttributeValues: {
                  ":plan": to.plan,
                  ":limit": to.limit,
                  ":person": person,
                  ":zero": 0,
                  ":one": 1,
                  ":unclaimed": UNCLAIMED_PLAN.id,
                  ":at": at,
                  ":live": tokens.length,
                },
              },
            },
            {
              Put: {
                TableName: this.table,
                Item: {
                  pk: teamPk(slug),
                  sk: memberSk(owner),
                  gsi1pk: owner,
                  gsi1sk: slug,
                  role: "owner",
                  label: null,
                  added_at: at,
                },
              },
            },
            {
              Update: {
                TableName: this.table,
                Key: { pk: creatorPk(person), sk: CREATOR_SK },
                UpdateExpression: "SET teams = if_not_exists(teams, :zero) + :one",
                ConditionExpression: "attribute_not_exists(teams) OR teams < :max",
                ExpressionAttributeValues: { ":zero": 0, ":one": 1, ":max": maxCreated },
              },
            },
            this.unclaimedCountDown(),
            this.billingGuard({ slug, ...to }, b),
            // Conditional on each token being live, so a revocation that commits first refuses the claim.
            ...tokens.flatMap((id) => revokeTokenWrites(this.table, slug, id, at)),
          ],
        });
        return "claimed";
      } catch (e) {
        const failed = cancellationReasons(e).map((r) => r.Code === "ConditionalCheckFailed");
        if (failed[0] || failed.slice(5).some(Boolean)) return "not_found";
        if (failed[2]) return "limit";
        // The billing version moved since it was read: read it again, as putTeam does.
        if (attempt < TX_CONFLICT_ATTEMPTS && failed[4]) continue;
        throw e;
      }
    }
  }

  async dueUnclaimed(now: number, max: number): Promise<Team[]> {
    // shortcut: a filtered scan of the teams table, as the compiler does every minute; add a sparse index when the table is large.
    const teams: Team[] = [];
    let start: Record<string, any> | undefined;
    do {
      const r = await this.db.send(
        new ScanCommand({
          TableName: this.table,
          FilterExpression: `sk = :team AND #plan = :unclaimed AND ${DUE} AND attribute_not_exists(deleted_at)`,
          ExpressionAttributeNames: { "#plan": "plan" },
          ExpressionAttributeValues: { ":team": TEAM_SK, ":unclaimed": UNCLAIMED_PLAN.id, ...dueValues(now) },
          ConsistentRead: true,
          ExclusiveStartKey: start,
        }),
      );
      for (const item of r.Items ?? []) teams.push(toTeam(item as TeamItem));
      start = r.LastEvaluatedKey;
    } while (start && teams.length < max);
    return teams.slice(0, max);
  }

  async removeUnclaimedTeam(slug: string, revision: number, now: number): Promise<"removed" | "conflict"> {
    try {
      await transactWithRetry(this.db, this.sleep, {
        TransactItems: [
          {
            // deleteTeam's tombstone, on its revision and empty-monitor conditions. Without the dates, the compiler
            // reads it as any deleted team's.
            Update: {
              TableName: this.table,
              Key: { pk: teamPk(slug), sk: TEAM_SK },
              UpdateExpression:
                "SET deleted_at = :now, revision = :next, monitors = :empty, channels = :none, removal_pending = :true REMOVE claim_by, delete_at",
              ConditionExpression: `attribute_not_exists(deleted_at) AND #plan = :unclaimed AND ${DUE} AND revision = :rev AND monitors = :empty`,
              ExpressionAttributeNames: { "#plan": "plan" },
              ExpressionAttributeValues: {
                ...dueValues(now),
                ":next": revision + 1,
                ":rev": revision,
                ":empty": "[]",
                ":none": {},
                ":true": true,
                ":unclaimed": UNCLAIMED_PLAN.id,
              },
            },
          },
          this.unclaimedCountDown(),
        ],
      });
    } catch (e) {
      if (cancellationReasons(e)[0]?.Code === "ConditionalCheckFailed") return "conflict";
      throw e;
    }
    await this.clearDeletedTeam(slug);
    return "removed";
  }

  async pendingRemovals(): Promise<{ slug: string; deletedAt: number }[]> {
    // shortcut: a filtered scan, as dueUnclaimed.
    const found: { slug: string; deletedAt: number }[] = [];
    let start: Record<string, any> | undefined;
    do {
      const r = await this.db.send(
        new ScanCommand({
          TableName: this.table,
          FilterExpression: "sk = :team AND attribute_exists(removal_pending)",
          ExpressionAttributeValues: { ":team": TEAM_SK },
          ProjectionExpression: "slug, deleted_at",
          ConsistentRead: true,
          ExclusiveStartKey: start,
        }),
      );
      for (const i of r.Items ?? []) found.push({ slug: i.slug, deletedAt: i.deleted_at });
      start = r.LastEvaluatedKey;
    } while (start);
    return found;
  }

  async removalDone(slug: string): Promise<void> {
    await this.db.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { pk: teamPk(slug), sk: TEAM_SK },
        UpdateExpression: "REMOVE removal_pending",
        ConditionExpression: "attribute_exists(deleted_at)",
      }),
    );
  }

  async members(slug: string): Promise<MemberRecord[]> {
    return (await this.snapshot(slug)).members.sort((a, b) =>
      a.principal < b.principal ? -1 : a.principal > b.principal ? 1 : 0,
    );
  }

  /**
   * A role change or removal: decides from a membership snapshot and writes on condition that members_version is
   * unchanged (advancing it), so two changes that each leave one owner cannot together leave none, and an actor
   * demoted after the route checked them cannot still commit.
   */
  private async changeMember<T extends string>(
    slug: string,
    principal: string,
    decide: (members: MemberRecord[]) => T | null,
    write: (m: MemberRecord) => Record<string, any>,
  ): Promise<T | "done" | "not_found"> {
    return this.fenced<T | "not_found">(slug, {
      decide: (s) => decide(s.members) ?? (s.members.some((x) => x.principal === principal) ? null : "not_found"),
      items: (s) => {
        const fence = DynamoTeamStore.liveAt(s.mv);
        return [
          {
            Update: {
              TableName: this.table,
              Key: { pk: teamPk(slug), sk: TEAM_SK },
              UpdateExpression: "SET members_version = :next",
              ConditionExpression: fence.condition,
              ExpressionAttributeValues: { ...fence.values, ":next": s.mv + 1 },
            },
          },
          write(s.members.find((x) => x.principal === principal)!),
        ];
      },
      // The member row vanished without the version moving: only a token sweep could, and tokens are not members.
      cancelled: (reasons) => (reasons[1]?.Code === "ConditionalCheckFailed" ? "not_found" : null),
    });
  }

  async setRole(
    slug: string,
    principal: string,
    role: Role,
    at: number,
    actor: Actor,
  ): Promise<"updated" | "not_found" | "last_owner" | "forbidden"> {
    const r = await this.changeMember<"last_owner" | "forbidden" | "not_found">(
      slug,
      principal,
      (members) => {
        if (!isOwner(members, actor)) return "forbidden";
        if (!members.some((x) => x.principal === principal)) return "not_found";
        return role === "member" && isLastOwner(members, principal) ? "last_owner" : null;
      },
      (m) => ({
        Update: {
          TableName: this.table,
          Key: { pk: teamPk(slug), sk: memberSk(principal) },
          UpdateExpression: "SET #role = :role, added_at = if_not_exists(added_at, :at)",
          ConditionExpression: "attribute_exists(sk)",
          ExpressionAttributeNames: { "#role": "role" },
          ExpressionAttributeValues: { ":role": role, ":at": m.addedAt ?? at },
        },
      }),
    );
    return r === "done" ? "updated" : r;
  }

  async removeMember(
    slug: string,
    principal: string,
    actor: Actor,
  ): Promise<"removed" | "not_found" | "last_owner" | "forbidden"> {
    const r = await this.changeMember<"last_owner" | "forbidden" | "not_found">(
      slug,
      principal,
      (members) => {
        if (!mayRemove(members, actor, principal)) return "forbidden";
        if (!members.some((x) => x.principal === principal)) return "not_found";
        return isLastOwner(members, principal) ? "last_owner" : null;
      },
      () => ({
        Delete: {
          TableName: this.table,
          Key: { pk: teamPk(slug), sk: memberSk(principal) },
          ConditionExpression: "attribute_exists(sk)",
        },
      }),
    );
    return r === "done" ? "removed" : r;
  }

  async createInvite(
    invite: InviteRecord,
    maxOpen: number,
    now: number,
    actor: Actor,
  ): Promise<"created" | "limit" | "forbidden"> {
    const item: InviteItem = {
      id: invite.id,
      team: invite.team,
      role: invite.role,
      label: invite.label,
      secret_hash: invite.secretHash,
      created_by: invite.createdBy,
      created_at: invite.createdAt,
      expires_at: invite.expiresAt,
    };
    const r = await this.fenced<"limit" | "forbidden">(invite.team, {
      withInvites: true,
      decide: (s) => {
        if (!isOwner(s.members, actor)) return "forbidden";
        return s.invites.filter((i) => i.expires_at > now).length >= maxOpen ? "limit" : null;
      },
      items: (s) => {
        const fence = DynamoTeamStore.liveAt(s.mv);
        const expired = s.invites.filter((i) => i.expires_at <= now).slice(0, EXPIRED_INVITES_PER_CREATE);
        return [
          {
            // Both versions were read before the members and invites they fence (snapshot).
            Update: {
              TableName: this.table,
              Key: { pk: teamPk(invite.team), sk: TEAM_SK },
              UpdateExpression: "SET invites_version = :next",
              ConditionExpression: `${fence.condition} AND ${versionAt("invites_version", s.iv)}`,
              ExpressionAttributeValues: { ...fence.values, ":next": s.iv + 1, ":invites_version": s.iv },
            },
          },
          {
            Put: {
              TableName: this.table,
              Item: { pk: teamPk(invite.team), sk: inviteSk(invite.id), ...item },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
          {
            Put: {
              TableName: this.table,
              Item: { pk: invitePk(invite.id), sk: INVITE_SK, team: invite.team },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
          ...expired.flatMap((i) => [
            { Delete: { TableName: this.table, Key: { pk: teamPk(invite.team), sk: inviteSk(i.id) } } },
            { Delete: { TableName: this.table, Key: { pk: invitePk(i.id), sk: INVITE_SK } } },
          ]),
        ];
      },
      cancelled: (reasons) => {
        if (reasons[1]?.Code === "ConditionalCheckFailed" || reasons[2]?.Code === "ConditionalCheckFailed") {
          throw new Error(`invite ${invite.id} exists`);
        }
        return null;
      },
    });
    if (r === "not_found") throw new Error(`team ${invite.team} not found`);
    return r === "done" ? "created" : r;
  }

  async listInvites(slug: string, now: number): Promise<InviteRecord[]> {
    const { team, invites } = await this.read(slug);
    if (!live(team)) return [];
    return invites
      .filter((i) => i.expires_at > now)
      .map(toInvite)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  async getInvite(id: string): Promise<InviteRecord | null> {
    // A key must stay within DynamoDB's limits; no real invite has another shape.
    if (!INVITE_ID.test(id)) return null;
    const lookup = await this.db.send(
      new GetCommand({ TableName: this.table, Key: { pk: invitePk(id), sk: INVITE_SK }, ConsistentRead: true }),
    );
    const team = lookup.Item?.team;
    if (typeof team !== "string") return null;
    const r = await this.db.send(
      new GetCommand({ TableName: this.table, Key: { pk: teamPk(team), sk: inviteSk(id) }, ConsistentRead: true }),
    );
    return r.Item ? toInvite(r.Item as InviteItem) : null;
  }

  async revokeInvite(
    slug: string,
    id: string,
    now: number,
    actor: Actor,
  ): Promise<"revoked" | "not_found" | "forbidden"> {
    if (!INVITE_ID.test(id)) return "not_found";
    const r = await this.fenced<"forbidden" | "not_found">(slug, {
      decide: (s) => (isOwner(s.members, actor) ? null : "forbidden"),
      items: (s) => {
        const fence = DynamoTeamStore.liveAt(s.mv);
        return [
          {
            Delete: {
              TableName: this.table,
              Key: { pk: teamPk(slug), sk: inviteSk(id) },
              ConditionExpression: "attribute_exists(pk) AND expires_at > :now",
              ExpressionAttributeValues: { ":now": now },
            },
          },
          { Delete: { TableName: this.table, Key: { pk: invitePk(id), sk: INVITE_SK } } },
          {
            ConditionCheck: {
              TableName: this.table,
              Key: { pk: teamPk(slug), sk: TEAM_SK },
              ConditionExpression: fence.condition,
              ExpressionAttributeValues: fence.values,
            },
          },
        ];
      },
      cancelled: (reasons) => (reasons[0]?.Code === "ConditionalCheckFailed" ? "not_found" : null),
    });
    return r === "done" ? "revoked" : r;
  }

  async acceptInvite(invite: InviteRecord, actor: Actor, now: number): Promise<"joined" | "member" | "not_found"> {
    const slug = invite.team;
    const r = await this.fenced<"member" | "not_found">(slug, {
      // Membership through any verified principal, an organization included, leaves the code open. The join is
      // conditional on the membership version that decision read, so it cannot race a concurrent join.
      decide: (s) => (isMemberOf(s.members, actor) ? "member" : null),
      items: (s) => {
        const fence = DynamoTeamStore.liveAt(s.mv);
        return [
          {
            Delete: {
              TableName: this.table,
              Key: { pk: teamPk(slug), sk: inviteSk(invite.id) },
              ConditionExpression: "attribute_exists(pk) AND expires_at > :now",
              ExpressionAttributeValues: { ":now": now },
            },
          },
          { Delete: { TableName: this.table, Key: { pk: invitePk(invite.id), sk: INVITE_SK } } },
          {
            Put: {
              TableName: this.table,
              Item: {
                pk: teamPk(slug),
                sk: memberSk(actor.user),
                gsi1pk: actor.user,
                gsi1sk: slug,
                role: invite.role,
                label: invite.label,
                added_at: now,
              },
              ConditionExpression: "attribute_not_exists(sk)",
            },
          },
          {
            Update: {
              TableName: this.table,
              Key: { pk: teamPk(slug), sk: TEAM_SK },
              UpdateExpression: "SET members_version = :next",
              ConditionExpression: fence.condition,
              ExpressionAttributeValues: { ...fence.values, ":next": s.mv + 1 },
            },
          },
        ];
      },
      // A spent, revoked or expired invite is final; a lost version means re-reading, which then answers member
      // or not_found as the new membership says.
      cancelled: (reasons) => (reasons[0]?.Code === "ConditionalCheckFailed" ? "not_found" : null),
    });
    return r === "done" ? "joined" : r;
  }

  private async teamItem(slug: string): Promise<TeamItem | null> {
    const r = await this.db.send(
      new GetCommand({ TableName: this.table, Key: { pk: teamPk(slug), sk: TEAM_SK }, ConsistentRead: true }),
    );
    return (r.Item as TeamItem | undefined) ?? null;
  }

  async putTeam(
    t: { slug: string; name: string; plan: string; limit: number | null },
    opts: { force?: boolean } = {},
  ): Promise<void> {
    assertTeamFields(t);
    // Creates the team, or updates its name, plan and limit without touching monitors or channels.
    const update = {
      TableName: this.table,
      Key: { pk: teamPk(t.slug), sk: TEAM_SK },
      UpdateExpression:
        "SET slug = :slug, #name = :name, #plan = :plan, #limit = :limit, " +
        "revision = if_not_exists(revision, :zero), monitors = if_not_exists(monitors, :empty), " +
        "channels = if_not_exists(channels, :none)",
      ExpressionAttributeNames: { "#name": "name", "#plan": "plan", "#limit": "limit" },
      ExpressionAttributeValues: {
        ":slug": t.slug,
        ":name": t.name,
        ":plan": t.plan,
        ":limit": t.limit,
        ":zero": 0,
        ":empty": "[]",
        ":none": {},
      },
    };
    // The billing guard: refused while a live subscription owns the team, unless forced. Every plan
    // write advances the billing version in the same transaction, creating the billing item at version 1 if there
    // is none, so a sync that read the old plan as its base (even at version 0) loses its condition and reads
    // again. With no live owner the team is at its base, so the plan written here becomes the base a later sync
    // of an ended owner restores.
    for (let attempt = 1; ; attempt++) {
      const b = await this.billingOf(t.slug);
      if (!opts.force && b.ownerSubscriptionId !== null && isLive(b.ownerStatus)) throw new BillingManagedError(t.slug);
      try {
        await transactWithRetry(this.db, this.sleep, { TransactItems: [{ Update: update }, this.billingGuard(t, b)] });
        return;
      } catch (e) {
        if (attempt < TX_CONFLICT_ATTEMPTS && cancellationReasons(e)[1]?.Code === "ConditionalCheckFailed") continue;
        throw e;
      }
    }
  }

  private async billingOf(slug: string): Promise<BillingRecord> {
    const r = await this.db.send(
      new GetCommand({ TableName: this.table, Key: { pk: billingPk(slug), sk: BILLING_SK }, ConsistentRead: true }),
    );
    return r.Item ? toBilling(r.Item) : emptyBilling(slug);
  }

  /** The billing write of a plan change (putTeam's guard), on condition that the version is still `b`'s. */
  private billingGuard(t: { slug: string; plan: string; limit: number | null }, b: BillingRecord) {
    const ownerLive = b.ownerSubscriptionId !== null && isLive(b.ownerStatus);
    const cond = versionCondition(b.version);
    return {
      Update: {
        TableName: this.table,
        Key: { pk: billingPk(t.slug), sk: BILLING_SK },
        UpdateExpression: ownerLive
          ? "SET team = :team, version = :next"
          : "SET team = :team, version = :next, base_plan = :bp, base_limit = :bl",
        ...cond,
        ExpressionAttributeValues: {
          ...cond.ExpressionAttributeValues,
          ":team": t.slug,
          ":next": b.version + 1,
          ...(ownerLive ? {} : { ":bp": t.plan, ":bl": t.limit }),
        },
      },
    };
  }

  async addMember(slug: string, principal: string): Promise<void> {
    await this.db.send(
      new PutCommand({
        TableName: this.table,
        Item: { pk: teamPk(slug), sk: memberSk(principal), gsi1pk: principal, gsi1sk: slug },
      }),
    );
  }

  async teamExists(slug: string): Promise<boolean> {
    return (await this.teamItem(slug)) !== null;
  }

  async createPersonalTeam(
    t: { slug: string; name: string; plan: string; limit: number | null },
    principal: string,
  ): Promise<"created" | "exists"> {
    assertTeamFields(t);
    const { slug, name, plan, limit } = t;
    const input = {
      TransactItems: [
        {
          Put: {
            TableName: this.table,
            Item: { pk: teamPk(slug), sk: TEAM_SK, slug, name, plan, limit, revision: 0, monitors: "[]", channels: {} },
            ConditionExpression: "attribute_not_exists(pk)",
          },
        },
        {
          Put: {
            TableName: this.table,
            Item: { pk: teamPk(slug), sk: memberSk(principal), gsi1pk: principal, gsi1sk: slug },
          },
        },
      ],
    };
    try {
      // A conflict is another write on the same slug still committing, usually the person's own
      // other first request. Answering before it lands would have the caller read a team that
      // is not there yet, so the send waits and tries again; the retry then finds it.
      await transactWithRetry(this.db, this.sleep, input);
      return "created";
    } catch (e) {
      if (cancellationReasons(e).some((r) => r.Code === "ConditionalCheckFailed")) return "exists";
      throw e;
    }
  }

  async listTeams(principals: string[]): Promise<Team[]> {
    const items = await this.teamItems([...(await this.slugsOf(principals))]);
    return items
      .filter(live)
      .map(toTeam)
      .sort((a, b) => a.slug.localeCompare(b.slug));
  }

  /** The slugs of the teams that hold a member item of any of the principals, deleted ones included. */
  private async slugsOf(principals: string[]): Promise<Set<string>> {
    const slugs = new Set<string>();
    for (const p of principals) {
      let start: Record<string, any> | undefined;
      do {
        const r = await this.db.send(
          new QueryCommand({
            TableName: this.table,
            IndexName: "by-principal",
            KeyConditionExpression: "gsi1pk = :p",
            ExpressionAttributeValues: { ":p": p },
            ExclusiveStartKey: start,
          }),
        );
        for (const i of r.Items ?? []) slugs.add(String(i.gsi1sk));
        start = r.LastEvaluatedKey;
      } while (start);
    }
    return slugs;
  }

  /** The team items at the slugs, tombstones included, read consistently, in no order. */
  private async teamItems(slugs: string[]): Promise<TeamItem[]> {
    const items: TeamItem[] = [];
    const keys = slugs.map((s) => ({ pk: teamPk(s), sk: TEAM_SK }));
    for (let i = 0; i < keys.length; i += 100) {
      let request: Record<string, any> | undefined = {
        [this.table]: { Keys: keys.slice(i, i + 100), ConsistentRead: true },
      };
      while (request && Object.keys(request).length) {
        const r: any = await this.db.send(new BatchGetCommand({ RequestItems: request }));
        items.push(...((r.Responses?.[this.table] ?? []) as TeamItem[]));
        request = r.UnprocessedKeys;
      }
    }
    return items;
  }

  async getTeam(slug: string, principals: string[]): Promise<Team | null> {
    const { team, members } = await this.read(slug);
    return live(team) && members.some((m) => principals.includes(m)) ? toTeam(team) : null;
  }

  async addChannel(slug: string, channel: Channel, encryptedSecret: string): Promise<AddChannelOutcome> {
    assertChannelFields(channel, encryptedSecret);
    // size() of a map is its number of entries, so the cap holds under concurrent adds.
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: teamPk(slug), sk: TEAM_SK },
          UpdateExpression: "SET channels.#n = :c",
          ConditionExpression:
            "attribute_exists(pk) AND attribute_not_exists(deleted_at) AND attribute_not_exists(channels.#n) AND size(channels) < :max",
          ExpressionAttributeNames: { "#n": channel.name },
          ExpressionAttributeValues: {
            ":c": { type: channel.type, secret: encryptedSecret },
            ":max": MAX_CHANNELS_PER_TEAM,
          },
          ReturnValuesOnConditionCheckFailure: "ALL_OLD",
        }),
      );
      return "created";
    } catch (e) {
      if (!(e instanceof ConditionalCheckFailedException)) throw e;
      const old = e.Item ? (unmarshall(e.Item as Record<string, AttributeValue>) as TeamItem) : null;
      if (!old) throw new Error(`team ${slug} not found`);
      if (old.deleted_at !== undefined) return "gone";
      return Object.hasOwn(old.channels ?? {}, channel.name) ? "exists" : "limit";
    }
  }

  async deleteChannel(slug: string, name: string): Promise<"deleted" | "not_found" | "in_use"> {
    // Check the monitors, then delete only if the revision is still the one checked.
    // An apply in between moves the revision, so the delete re-checks against it.
    for (let attempt = 0; attempt < 5; attempt++) {
      const item = await this.teamItem(slug);
      if (!item || !Object.hasOwn(item.channels ?? {}, name)) return "not_found";
      const monitors = JSON.parse(item.monitors) as Monitor[];
      if (monitors.some((m) => m.channels.includes(name))) return "in_use";
      try {
        await this.db.send(
          new UpdateCommand({
            TableName: this.table,
            Key: { pk: teamPk(slug), sk: TEAM_SK },
            UpdateExpression: "REMOVE channels.#n",
            ConditionExpression: "attribute_exists(channels.#n) AND revision = :rev",
            ExpressionAttributeNames: { "#n": name },
            ExpressionAttributeValues: { ":rev": item.revision },
          }),
        );
        return "deleted";
      } catch (e) {
        if (!(e instanceof ConditionalCheckFailedException)) throw e;
      }
    }
    throw new Error(`channel ${name} of ${slug}: delete kept conflicting with concurrent applies`);
  }

  async channelSecret(slug: string, name: string): Promise<string | null> {
    const item = await this.teamItem(slug);
    return item && Object.hasOwn(item.channels ?? {}, name) ? item.channels[name].secret : null;
  }

  async takeTestSend(slug: string, at: number, max: number): Promise<boolean> {
    const window = Math.floor(at / TEST_SEND_WINDOW_MS);
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: testSendPk(slug), sk: `WINDOW#${window}` },
          UpdateExpression: "ADD #n :one SET #ttl = :ttl",
          ConditionExpression: "attribute_not_exists(#n) OR #n < :max",
          ExpressionAttributeNames: { "#n": "count", "#ttl": "ttl" },
          // Kept one hour past its window, then left to the table's TTL.
          ExpressionAttributeValues: {
            ":one": 1,
            ":max": max,
            ":ttl": Math.floor(((window + 1) * TEST_SEND_WINDOW_MS + 3600_000) / 1000),
          },
        }),
      );
      return true;
    } catch (e) {
      if (e instanceof ConditionalCheckFailedException) return false;
      throw e;
    }
  }

  async teamDeleted(slug: string): Promise<boolean> {
    const item = await this.teamItem(slug);
    return item !== null && !live(item);
  }

  async monitorRoutes(slug: string, monitor: string): Promise<ChannelRoute[] | null> {
    const item = await this.teamItem(slug);
    const m = item ? (JSON.parse(item.monitors) as Monitor[]).find((x) => x.name === monitor) : undefined;
    if (!item || !m) return null;
    const channels = item.channels ?? {};
    return m.channels.flatMap((n) =>
      Object.hasOwn(channels, n) ? [{ name: n, type: channels[n].type, secret: channels[n].secret }] : [],
    );
  }

  async applyMonitors(
    slug: string,
    baseRevision: number,
    monitors: Monitor[],
    shared: readonly SharedFunctions[] = [],
  ): Promise<ApplyOutcome> {
    const json = JSON.stringify(monitors);
    if (Buffer.byteLength(json, "utf8") > MAX_MONITOR_SET_BYTES) return { ok: false, reason: "too_large" };
    const used = [...new Set(monitors.flatMap((m) => m.channels))];
    // One attribute_exists per distinct channel. A team holds at most MAX_CHANNELS_PER_TEAM,
    // which keeps the condition near 1 KB, well inside DynamoDB's 4 KB expression limit.
    // A set naming more distinct channels than any team can hold cannot pass; refuse it unwritten.
    if (used.length > MAX_CHANNELS_PER_TEAM) {
      const current = await this.teamItem(slug);
      if (!current) throw new Error(`team ${slug} vanished during apply`);
      if (current.revision !== baseRevision) return { ok: false, reason: "stale", current: current.revision };
      return { ok: false, reason: "missing_channel", team: toTeam(current) };
    }
    if (shared.length > MAX_SHARED_FUNCTION_ENTRIES_PER_APPLY) {
      throw new Error(`an apply may change at most ${MAX_SHARED_FUNCTION_ENTRIES_PER_APPLY} shared function entries`);
    }
    const names: Record<string, string> = { "#limit": "limit" };
    // The limit is read in the write, so a limit lowered after the handler's check still holds.
    const conditions = [
      "revision = :base",
      "(attribute_not_exists(#limit) OR attribute_type(#limit, :null) OR #limit >= :count)",
    ];
    used.forEach((c, i) => {
      names[`#c${i}`] = c;
      conditions.push(`attribute_exists(channels.#c${i})`);
    });
    const update = {
      TableName: this.table,
      Key: { pk: teamPk(slug), sk: TEAM_SK },
      UpdateExpression: "SET monitors = :m, revision = :next",
      ConditionExpression: conditions.join(" AND "),
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: {
        ":base": baseRevision,
        ":next": baseRevision + 1,
        ":m": json,
        ":null": "NULL",
        ":count": monitors.length,
      },
      ReturnValuesOnConditionCheckFailure: "ALL_OLD" as const,
    };
    let old: TeamItem | null;
    if (!shared.length) {
      try {
        const r = await this.db.send(new UpdateCommand({ ...update, ReturnValues: "ALL_NEW" }));
        return { ok: true, team: toTeam(r.Attributes as TeamItem) };
      } catch (e) {
        if (!(e instanceof ConditionalCheckFailedException)) throw e;
        old = e.Item ? (unmarshall(e.Item as Record<string, AttributeValue>) as TeamItem) : await this.teamItem(slug);
      }
    } else {
      try {
        await this.db.send(
          new TransactWriteCommand({
            TransactItems: [
              { Update: update },
              {
                ConditionCheck: {
                  TableName: this.table,
                  Key: INDEX_MARKER,
                  ConditionExpression: "attribute_exists(pk)",
                },
              },
              ...shared.map((e) => this.sharedWrite(e)),
            ],
          }),
        );
      } catch (e) {
        const reasons = cancellationReasons(e);
        if (!reasons.length) throw e;
        if (reasons[0].Code !== "ConditionalCheckFailed" && reasons[1]?.Code === "ConditionalCheckFailed") {
          return { ok: false, reason: "unindexed" };
        }
        if (reasons[0].Code !== "ConditionalCheckFailed") {
          // An index entry moved since it was read, or a concurrent write conflicted: read, check and try again.
          if (reasons.every((r) => ["None", "ConditionalCheckFailed", "TransactionConflict"].includes(r.Code ?? ""))) {
            return { ok: false, reason: "contended" };
          }
          throw e;
        }
        old = reasons[0].Item
          ? (unmarshall(reasons[0].Item as Record<string, AttributeValue>) as TeamItem)
          : await this.teamItem(slug);
        return this.refused(slug, baseRevision, monitors, old);
      }
      // A transaction returns no item: the team as written, from a read that a later write may have overtaken.
      const after = await this.teamItem(slug);
      if (!after) throw new Error(`team ${slug} vanished during apply`);
      return {
        ok: true,
        team: { ...toTeam(after), revision: baseRevision + 1, monitors: JSON.parse(json) as Monitor[] },
      };
    }
    return this.refused(slug, baseRevision, monitors, old);
  }

  /** Why the conditional team write failed, from the item as it stood. */
  private refused(slug: string, baseRevision: number, monitors: Monitor[], old: TeamItem | null): ApplyOutcome {
    if (!old) throw new Error(`team ${slug} vanished during apply`);
    if (old.revision !== baseRevision) return { ok: false, reason: "stale", current: old.revision };
    const limit = old.limit ?? null;
    if (limit !== null && monitors.length > limit) {
      return { ok: false, reason: "quota", limit, count: monitors.length };
    }
    return { ok: false, reason: "missing_channel", team: toTeam(old) };
  }

  /**
   * The transaction item that writes an index entry back, on condition that it is still at the version read. It is
   * always a put, never a delete: an entry with no declarations stays as a tombstone at the next version, so
   * versions only increase and a stale apply holding an old version can never match a recreated entry.
   */
  private sharedWrite(e: SharedFunctions) {
    const Key = { pk: sharedPk(e), sk: SHARED_SK };
    const unchanged =
      e.version === 0
        ? { ConditionExpression: "attribute_not_exists(pk)" }
        : { ConditionExpression: "version = :v", ExpressionAttributeValues: { ":v": e.version } };
    return {
      Put: {
        TableName: this.table,
        Item: {
          ...Key,
          network: e.network,
          address: e.address,
          version: e.version + 1,
          declarations: JSON.stringify(e.declarations),
        },
        ...unchanged,
      },
    };
  }

  async sharedFunctions(keys: readonly AddressKey[]): Promise<SharedFunctions[]> {
    const found = new Map<string, SharedFunctions>();
    for (let i = 0; i < keys.length; i += 100) {
      let request: Record<string, any>[] = keys.slice(i, i + 100).map((k) => ({ pk: sharedPk(k), sk: SHARED_SK }));
      for (let attempt = 1; request.length; attempt++) {
        if (attempt > 8) throw new Error("shared function entries: reads kept coming back unprocessed");
        const r = await this.db.send(
          new BatchGetCommand({ RequestItems: { [this.table]: { Keys: request, ConsistentRead: true } } }),
        );
        for (const item of r.Responses?.[this.table] ?? []) found.set(String(item.pk), toShared(item));
        request = (r.UnprocessedKeys?.[this.table]?.Keys as Record<string, any>[] | undefined) ?? [];
        if (request.length) await new Promise((res) => setTimeout(res, 10 * 2 ** attempt));
      }
    }
    return keys.map((k) => found.get(sharedPk(k)) ?? { ...k, version: 0, declarations: {} });
  }

  async functionsIndexed(): Promise<boolean> {
    const r = await this.db.send(new GetCommand({ TableName: this.table, Key: INDEX_MARKER, ConsistentRead: true }));
    return r.Item !== undefined;
  }

  /**
   * Builds the index from every stored team's function declarations (scripts/index-functions.ts), for monitors
   * stored before the index existed, and writes the marker that apply requires last. Until the marker exists, no
   * apply can change a declaration, so the team items this scans cannot change underneath it.
   *
   * One build at a time: it takes a run lock (pk FUNCTIONS, sk BUILDING) on condition that neither the lock nor the
   * marker exists, and every entry it writes is conditioned in the same transaction on the marker still being
   * absent and the lock still being its own. A build that lost its lock (`takeover` by a later build, for one that
   * crashed) or that another build finished before can therefore write nothing more: a lagging builder can never
   * restore a declaration that a team released after the index opened. The marker is written, and the lock
   * released, in one transaction conditioned on the lock. Refuses once the marker exists, since apply maintains the
   * index from then on. Returns how many entries it wrote.
   */
  async indexStoredFunctions(opts: IndexBuildOptions = {}): Promise<number> {
    if (await this.functionsIndexed()) {
      throw new Error("the function index is already built; apply maintains it from here");
    }
    const run = randomUUID();
    const markerAbsent = {
      ConditionCheck: { TableName: this.table, Key: INDEX_MARKER, ConditionExpression: "attribute_not_exists(pk)" },
    };
    const lockMine = {
      ConditionCheck: {
        TableName: this.table,
        Key: BUILD_LOCK,
        ConditionExpression: "run = :run",
        ExpressionAttributeValues: { ":run": run },
      },
    };
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.table,
                Item: { ...BUILD_LOCK, run, at: new Date().toISOString() },
                ...(opts.takeover ? {} : { ConditionExpression: "attribute_not_exists(pk)" }),
              },
            },
            markerAbsent,
          ],
        }),
      );
    } catch (e) {
      const reasons = cancellationReasons(e);
      if (reasons[1]?.Code === "ConditionalCheckFailed") {
        throw new Error("the function index is already built; apply maintains it from here");
      }
      if (reasons[0]?.Code === "ConditionalCheckFailed") {
        throw new Error(
          "another index build holds the lock; once it has stopped (it cannot finish if it crashed), run again with --takeover",
        );
      }
      throw e;
    }
    const lost = () =>
      new Error("this index build lost its lock or another build finished first; it wrote nothing further");

    const teams: { slug: string; monitors: Monitor[] }[] = [];
    let start: Record<string, any> | undefined;
    do {
      const r = await this.db.send(
        new ScanCommand({
          TableName: this.table,
          FilterExpression: "sk = :team",
          ProjectionExpression: "slug, monitors",
          ExpressionAttributeValues: { ":team": TEAM_SK },
          ConsistentRead: true,
          ExclusiveStartKey: start,
        }),
      );
      for (const item of r.Items ?? []) {
        teams.push({ slug: String(item.slug), monitors: JSON.parse(String(item.monitors ?? "[]")) as Monitor[] });
      }
      start = r.LastEvaluatedKey;
    } while (start);
    await opts.afterScan?.();

    let written = 0;
    for (const key of functionAddresses(teams.flatMap((t) => t.monitors))) {
      for (let attempt = 1; ; attempt++) {
        const [entry] = await this.sharedFunctions([key]);
        const merged = mergeStoredFunctions(entry, teams);
        if (JSON.stringify(merged.declarations) === JSON.stringify(entry.declarations)) break;
        try {
          await this.db.send(
            new TransactWriteCommand({ TransactItems: [this.sharedWrite(merged), markerAbsent, lockMine] }),
          );
          written++;
          break;
        } catch (e) {
          const reasons = cancellationReasons(e);
          if (!reasons.length) throw e;
          if (reasons[1]?.Code === "ConditionalCheckFailed" || reasons[2]?.Code === "ConditionalCheckFailed") {
            throw lost();
          }
          if (attempt >= 8) throw e;
        }
      }
    }
    try {
      await this.db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.table,
                Item: { ...INDEX_MARKER, at: new Date().toISOString() },
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
            {
              Delete: {
                TableName: this.table,
                Key: BUILD_LOCK,
                ConditionExpression: "run = :run",
                ExpressionAttributeValues: { ":run": run },
              },
            },
          ],
        }),
      );
    } catch (e) {
      if (cancellationReasons(e).some((r) => r.Code === "ConditionalCheckFailed")) throw lost();
      throw e;
    }
    return written;
  }
}

export interface IndexBuildOptions {
  /** Replace a lock left by a build that has stopped; that build can then write nothing more. */
  takeover?: boolean;
  /** Test seam: runs after the scan of the team items, before any entry is written. */
  afterScan?: () => Promise<void>;
}

/** Held by the one index build running (indexStoredFunctions); `run` names it. */
const BUILD_LOCK = { pk: "FUNCTIONS", sk: "BUILDING" };
/** Written last by the index build; every apply that changes a shared function entry requires it. */
const INDEX_MARKER = { pk: "FUNCTIONS", sk: "INDEXED" };
const SHARED_SK = "FUNCTIONS";
const sharedPk = (k: AddressKey) => `FUNCTIONS#${k.network}#${k.address}`;
const toShared = (item: Record<string, any>): SharedFunctions => ({
  network: String(item.network),
  address: String(item.address),
  version: Number(item.version),
  declarations: JSON.parse(String(item.declarations ?? "{}")) as SharedFunctions["declarations"],
});

const compilePk = (network: string) => `COMPILE#${network}`;
const compileSk = (slug: string) => `TEAM#${slug}`;

export class DynamoCompileStatusStore implements CompileStatusStore {
  constructor(
    private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly table: string,
  ) {}

  async get(team: string, network: string): Promise<CompileStatus | null> {
    const r = await this.db.send(
      new GetCommand({
        TableName: this.table,
        Key: { pk: compilePk(network), sk: compileSk(team) },
        ConsistentRead: true,
      }),
    );
    if (!r.Item || r.Item.cleared === true) return null;
    return {
      version: String(r.Item.version),
      revision: Number(r.Item.revision),
      errors: JSON.parse(String(r.Item.errors ?? "[]")) as CompileStatusError[],
      omitted: JSON.parse(String(r.Item.omitted ?? "[]")) as string[],
      teamWide: r.Item.team_wide === true,
      ...(typeof r.Item.compiled_at === "string" ? { compiledAt: r.Item.compiled_at } : {}),
    };
  }

  async replace(network: string, statuses: ReadonlyMap<string, CompileStatus>, fence?: CompileFence): Promise<void> {
    if (fence) {
      await this.replaceFenced(network, statuses, fence);
      return;
    }
    const existing = await this.existing(network);
    const keep = new Set([...statuses.keys()].map(compileSk));
    const writes: Record<string, any>[] = [
      ...[...statuses].map(([team, status]) => ({ PutRequest: { Item: this.item(network, team, status) } })),
      ...existing
        .filter((sk) => !keep.has(sk))
        .map((sk) => ({ DeleteRequest: { Key: { pk: compilePk(network), sk } } })),
    ];
    for (let i = 0; i < writes.length; i += 25) {
      let pending: Record<string, any>[] | undefined = writes.slice(i, i + 25);
      for (let attempt = 0; pending?.length; attempt++) {
        if (attempt === 8)
          throw new Error(`compile status writes for ${network} still unprocessed after ${attempt} tries`);
        const r: any = await this.db.send(new BatchWriteCommand({ RequestItems: { [this.table]: pending } }));
        pending = r.UnprocessedItems?.[this.table];
        if (pending?.length) await new Promise((done) => setTimeout(done, 50 * 2 ** attempt));
      }
    }
  }

  /**
   * Each write is conditional on the stored record being from an older version (`gen`), or from the same version and
   * the same or an older team revision, so statuses a slow run writes after a newer version's, or after a repair of
   * the same version that read a newer team revision, never replace them. A team with nothing left out gets a cleared
   * marker carrying the version and revision, not a delete, so a late write cannot recreate its record either.
   * Records without `gen` predate fencing and count as oldest.
   */
  private async replaceFenced(network: string, statuses: ReadonlyMap<string, CompileStatus>, fence: CompileFence) {
    const gen = versionNumber(fence.version);
    const older = "attribute_not_exists(pk) OR attribute_not_exists(gen)";
    const put = `${older} OR gen < :gen OR (gen = :gen AND (attribute_not_exists(revision) OR revision <= :rev))`;
    const remove = `${older} OR gen <= :gen`;
    const mine = new Set([...fence.teams.keys(), ...statuses.keys()]);
    const keep = new Set([...mine].map(compileSk));
    const stale = (await this.existing(network)).filter((sk) => !keep.has(sk));
    const writes: (() => Promise<unknown>)[] = [
      ...[...mine].map((team) => () => {
        const status = statuses.get(team);
        const revision = status?.revision ?? fence.teams.get(team) ?? 0;
        const Item = status
          ? { ...this.item(network, team, status), gen }
          : { pk: compilePk(network), sk: compileSk(team), version: fence.version, revision, gen, cleared: true };
        return this.db.send(
          new PutCommand({
            TableName: this.table,
            Item,
            ConditionExpression: put,
            ExpressionAttributeValues: { ":gen": gen, ":rev": revision },
          }),
        );
      }),
      ...stale.map(
        (sk) => () =>
          this.db.send(
            new DeleteCommand({
              TableName: this.table,
              Key: { pk: compilePk(network), sk },
              ConditionExpression: remove,
              ExpressionAttributeValues: { ":gen": gen },
            }),
          ),
      ),
    ];
    for (let i = 0; i < writes.length; i += 25) {
      await Promise.all(
        writes.slice(i, i + 25).map(async (write) => {
          try {
            await write();
          } catch (e) {
            // A newer version's record is there: this write is the stale one.
            if (!(e instanceof ConditionalCheckFailedException)) throw e;
          }
        }),
      );
    }
  }

  private item(network: string, team: string, status: CompileStatus) {
    const s = cappedStatus(status);
    return {
      pk: compilePk(network),
      sk: compileSk(team),
      version: s.version,
      revision: s.revision,
      errors: JSON.stringify(s.errors),
      omitted: JSON.stringify(s.omitted ?? []),
      team_wide: s.teamWide === true,
      ...(s.compiledAt === undefined ? {} : { compiled_at: s.compiledAt }),
    };
  }

  private async existing(network: string): Promise<string[]> {
    const existing: string[] = [];
    let start: Record<string, any> | undefined;
    do {
      const r = await this.db.send(
        new QueryCommand({
          TableName: this.table,
          // Team records only: the partition also holds the compiler's remembered engine rejections.
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :team)",
          ProjectionExpression: "sk",
          ExpressionAttributeValues: { ":pk": compilePk(network), ":team": "TEAM#" },
          ConsistentRead: true,
          ExclusiveStartKey: start,
        }),
      );
      for (const i of r.Items ?? []) existing.push(String(i.sk));
      start = r.LastEvaluatedKey;
    } while (start);
    return existing;
  }
}

const REJECTIONS_SK = "REJECTIONS";

export class DynamoRejectionStore implements RejectionStore {
  constructor(
    private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly table: string,
  ) {}

  async get(network: string): Promise<RejectionState> {
    const r = await this.db.send(
      new GetCommand({
        TableName: this.table,
        Key: { pk: compilePk(network), sk: REJECTIONS_SK },
        ConsistentRead: true,
      }),
    );
    if (!r.Item) return { rejections: [], statusVersion: null, rev: 0 };
    return {
      rejections: JSON.parse(String(r.Item.rejections ?? "[]")) as EngineRejection[],
      statusVersion: typeof r.Item.status_version === "string" ? r.Item.status_version : null,
      ...(typeof r.Item.status_format === "number" ? { statusFormat: r.Item.status_format } : {}),
      rev: Number(r.Item.rev ?? 0),
    };
  }

  async put(
    network: string,
    state: Pick<RejectionState, "rejections" | "statusVersion" | "statusFormat">,
    expectedRev: number,
  ): Promise<number> {
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.table,
          Item: {
            pk: compilePk(network),
            sk: REJECTIONS_SK,
            rejections: JSON.stringify(state.rejections),
            ...(state.statusVersion === null ? {} : { status_version: state.statusVersion }),
            ...(state.statusFormat === undefined ? {} : { status_format: state.statusFormat }),
            rev: expectedRev + 1,
          },
          ...(expectedRev === 0
            ? { ConditionExpression: "attribute_not_exists(pk)" }
            : { ConditionExpression: "rev = :rev", ExpressionAttributeValues: { ":rev": expectedRev } }),
        }),
      );
    } catch (e) {
      if (e instanceof ConditionalCheckFailedException) throw new RejectionConflict(network);
      throw e;
    }
    return expectedRev + 1;
  }
}

export const enginePk = (network: string) => `ENGINE#${network}`;
export const ENGINE_SK = "STATUS";

export class DynamoEngineStatusStore implements EngineStatusStore {
  constructor(
    private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly table: string,
  ) {}

  async get(network: string): Promise<EngineStatusRecord | null> {
    const r = await this.db.send(
      new GetCommand({ TableName: this.table, Key: { pk: enginePk(network), sk: ENGINE_SK }, ConsistentRead: true }),
    );
    if (!r.Item) return null;
    return {
      network,
      relayedAt: Number(r.Item.relayed_at),
      status: JSON.parse(String(r.Item.status)) as EngineStatusFile,
    };
  }

  async put(record: EngineStatusRecord): Promise<void> {
    await this.db.send(
      new PutCommand({
        TableName: this.table,
        Item: {
          pk: enginePk(record.network),
          sk: ENGINE_SK,
          status: JSON.stringify(record.status),
          written_at: record.status.written_at,
          relayed_at: record.relayedAt,
        },
      }),
    );
  }
}

export class DynamoPlanStore implements PlanStore {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
  ) {}

  async put(p: PlanRecord): Promise<void> {
    await this.db.send(
      new PutCommand({
        TableName: this.table,
        Item: {
          plan_id: p.id,
          caller: p.caller,
          team: p.team,
          base_revision: p.baseRevision,
          list_key: p.listKey,
          expires_at: Math.ceil(p.expiresAt / 1000),
        },
        ConditionExpression: "attribute_not_exists(plan_id)",
      }),
    );
  }

  async get(id: string, now: number): Promise<PlanRecord | null> {
    const r = await this.db.send(new GetCommand({ TableName: this.table, Key: { plan_id: id }, ConsistentRead: true }));
    const i = r.Item;
    if (!i || i.list_key === undefined) return null;
    const expiresAt = Number(i.expires_at) * 1000;
    if (expiresAt <= now) return null;
    return {
      id: String(i.plan_id),
      caller: String(i.caller),
      team: String(i.team),
      baseRevision: Number(i.base_revision),
      listKey: String(i.list_key),
      expiresAt,
    };
  }
}

const linkKey = (id: string) => ({ plan_id: `link#${id}` });

export class DynamoLinkStore implements LinkStore {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
  ) {}

  async put({ id, expiresAt, ...rest }: ChannelLink): Promise<void> {
    await this.db.send(
      new PutCommand({
        TableName: this.table,
        Item: { ...linkKey(id), expires_at: Math.ceil(expiresAt / 1000), ...rest },
        ConditionExpression: "attribute_not_exists(plan_id)",
      }),
    );
  }

  async get(id: string, now: number): Promise<ChannelLink | null> {
    const r = await this.db.send(new GetCommand({ TableName: this.table, Key: linkKey(id), ConsistentRead: true }));
    if (!r.Item) return null;
    const { plan_id: _, expires_at, ...rest } = r.Item;
    const expiresAt = Number(expires_at) * 1000;
    return expiresAt > now ? ({ ...rest, id, expiresAt } as ChannelLink) : null;
  }

  async bind(id: string, session: string): Promise<void> {
    await this.update(id, {
      UpdateExpression: "SET #session = :session",
      ConditionExpression: "spent = :false",
      ExpressionAttributeNames: { "#session": "session" },
      ExpressionAttributeValues: { ":session": session, ":false": false },
    });
  }

  async spend(id: string): Promise<void> {
    await this.update(id, {
      UpdateExpression: "SET spent = :true",
      ConditionExpression: "attribute_exists(plan_id)",
      ExpressionAttributeValues: { ":true": true },
    });
  }

  /** An unmet condition is the interface's "does nothing"; it also never recreates an item TTL removed. */
  private async update(id: string, change: Omit<UpdateCommandInput, "TableName" | "Key">): Promise<void> {
    try {
      await this.db.send(new UpdateCommand({ TableName: this.table, Key: linkKey(id), ...change }));
    } catch (e) {
      if (!(e instanceof ConditionalCheckFailedException)) throw e;
    }
  }
}

const alertSk = (a: Alert) => `${new Date(a.at).toISOString()}#${a.id}`;
const lastAlertsPk = (team: string) => `last#${team}`;
const teamMonitor = (team: string, monitor: string) => JSON.stringify([team, monitor]);
const toAlert = (i: Record<string, any>): Alert => ({
  id: i.id,
  monitor: i.monitor,
  severity: i.severity,
  at: i.at,
  network: i.network,
  tx_hash: i.tx_hash,
  summary: i.summary,
});

export class DynamoAlertStore implements AlertStore {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly sleep: (ms: number) => Promise<void> = realSleep,
  ) {}

  /**
   * Conditional on the item not existing, so the alert path's retries never
   * write an alert twice (its ids derive from team, monitor, tx and log index).
   * Attributes beyond Alert's (the router stores log_index) are kept as written.
   */
  async record(team: string, a: Alert): Promise<void> {
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.table,
          Item: {
            team,
            sk: alertSk(a),
            team_monitor: teamMonitor(team, a.monitor),
            ...a,
            expires_at: alertExpiresAt(a.at),
          },
          ConditionExpression: "attribute_not_exists(sk)",
        }),
      );
    } catch (e) {
      if (!(e instanceof ConditionalCheckFailedException)) throw e;
    }
  }

  async recordLastAlert(team: string, monitor: string, at: string): Promise<void> {
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { team: lastAlertsPk(team), sk: monitor },
          UpdateExpression: "SET last_alert_at = :at",
          ConditionExpression: "attribute_not_exists(last_alert_at) OR last_alert_at < :at",
          // One fixed-width form, so the comparison of strings is one of dates.
          ExpressionAttributeValues: { ":at": new Date(at).toISOString() },
        }),
      );
    } catch (e) {
      if (!(e instanceof ConditionalCheckFailedException)) throw e;
    }
  }

  async forgetLastAlerts(team: string, monitors: string[]): Promise<void> {
    if (!monitors.length) return;
    // Most monitors have never alerted: read which dates exist rather than delete one per name.
    const stored = await this.lastAlerts(team);
    await Promise.all(
      monitors
        .filter((m) => stored.has(m))
        .map((m) =>
          this.db.send(new DeleteCommand({ TableName: this.table, Key: { team: lastAlertsPk(team), sk: m } })),
        ),
    );
  }

  /** Every date recordLastAlert stored for the team, by monitor. */
  async lastAlerts(team: string): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    let start: Record<string, any> | undefined;
    do {
      const r = await this.db.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "team = :t",
          ExpressionAttributeValues: { ":t": lastAlertsPk(team) },
          ConsistentRead: true,
          ExclusiveStartKey: start,
        }),
      );
      for (const i of r.Items ?? []) out.set(String(i.sk), String(i.last_alert_at));
      start = r.LastEvaluatedKey;
    } while (start);
    return out;
  }

  private async query(input: QueryCommandInput, limit: number): Promise<Alert[]> {
    const out: Alert[] = [];
    let start: Record<string, any> | undefined;
    do {
      const r = await this.db.send(new QueryCommand({ ...input, Limit: limit, ExclusiveStartKey: start }));
      for (const i of r.Items ?? []) if (out.length < limit) out.push(toAlert(i));
      start = r.LastEvaluatedKey;
    } while (start && out.length < limit);
    return out;
  }

  async list(team: string, opts: { monitor?: string; since?: number; now?: number; limit: number }): Promise<Alert[]> {
    // In the key condition, not a filter: an expired alert takes no place in a page or in `limit`.
    const lower = new Date(Math.max(opts.since ?? 0, oldestKeptAlert(opts.now ?? Date.now()))).toISOString();
    if (opts.monitor !== undefined) {
      return this.query(
        {
          TableName: this.table,
          IndexName: "by-monitor",
          KeyConditionExpression: "team_monitor = :tm AND sk >= :lo",
          ExpressionAttributeValues: { ":tm": teamMonitor(team, opts.monitor), ":lo": lower },
          ScanIndexForward: false,
        },
        opts.limit,
      );
    }
    return this.query(
      {
        TableName: this.table,
        KeyConditionExpression: "team = :t AND sk >= :lo",
        ExpressionAttributeValues: { ":t": team, ":lo": lower },
        ScanIndexForward: false,
      },
      opts.limit,
    );
  }

  async summary(team: string, monitors: string[], now: number): Promise<Map<string, AlertSummary>> {
    const out = new Map<string, AlertSummary>(monitors.map((m) => [m, { lastAlertAt: null, alerts24h: 0 }]));
    if (!monitors.length) return out;
    // One query counts the last 24 hours for every monitor and finds their latest alert in it.
    // Each page is folded in as it arrives, so memory stays at one page whatever the alert volume.
    const projection = { ProjectionExpression: "#m, #at", ExpressionAttributeNames: { "#m": "monitor", "#at": "at" } };
    let start: Record<string, any> | undefined;
    do {
      const r = await this.db.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "team = :t AND sk >= :lo",
          ExpressionAttributeValues: { ":t": team, ":lo": new Date(now - DAY).toISOString() },
          ScanIndexForward: false,
          ExclusiveStartKey: start,
          ...projection,
        }),
      );
      for (const i of r.Items ?? []) {
        const s = out.get(String(i.monitor));
        if (s) {
          s.alerts24h += 1;
          s.lastAlertAt ??= String(i.at);
        }
      }
      start = r.LastEvaluatedKey;
    } while (start);
    // Monitors quiet for a day need one indexed lookup each for their latest alert still kept, and the dates stored
    // for them (one query), which outlive the alerts. The later wins: the alert path writes the stored date best
    // effort, so it can be missing or behind.
    const quiet = monitors.filter((m) => out.get(m)!.lastAlertAt === null);
    if (!quiet.length) return out;
    const lower = new Date(oldestKeptAlert(now)).toISOString();
    const [stored, kept] = await Promise.all([
      this.lastAlerts(team),
      Promise.all(
        quiet.map((m) =>
          this.query(
            {
              TableName: this.table,
              IndexName: "by-monitor",
              KeyConditionExpression: "team_monitor = :tm AND sk >= :lo",
              ExpressionAttributeValues: { ":tm": teamMonitor(team, m), ":lo": lower },
              ScanIndexForward: false,
            },
            1,
          ),
        ),
      ),
    ]);
    quiet.forEach((m, i) => (out.get(m)!.lastAlertAt = laterDate(kept[i][0]?.at, stored.get(m))));
    return out;
  }

  async deleteAll(team: string, stop: () => boolean = () => false): Promise<number> {
    // No lower bound on the time, unlike every read: an expired alert is still an item until the TTL deletes it.
    let n = 0;
    for (const partition of [team, lastAlertsPk(team)]) {
      if (n > 0 && stop()) break;
      n += await deleteQueried(
        this.db,
        this.sleep,
        this.table,
        {
          KeyConditionExpression: "team = :t",
          ExpressionAttributeValues: { ":t": partition },
          ProjectionExpression: "team, sk",
        },
        (i) => ({ team: i.team, sk: i.sk }),
        undefined,
        stop,
      );
    }
    return n;
  }
}

const TOKEN_SK = "TOKEN";
const tokenPk = (id: string) => `TOKEN#${id}`;

interface TokenItem {
  id: string;
  team: string;
  name: string;
  secret_hash: string;
  created_by: string;
  created_at: number;
  expires_at: number;
  revoked_at?: number;
}

const toToken = (i: TokenItem): TokenRecord => ({
  id: i.id,
  team: i.team,
  name: i.name,
  secretHash: i.secret_hash,
  createdBy: i.created_by,
  createdAt: i.created_at,
  expiresAt: i.expires_at,
  revokedAt: i.revoked_at ?? null,
});

/** A new token's item, without its key; revoked_at stays absent until revocation. */
const tokenItem = (t: TokenRecord): TokenItem => ({
  id: t.id,
  team: t.team,
  name: t.name,
  secret_hash: t.secretHash,
  created_by: t.createdBy,
  created_at: t.createdAt,
  expires_at: t.expiresAt,
});

/** The two writes that revoke a team's live token; the transaction they join also lowers the team's live_tokens. */
const revokeTokenWrites = (table: string, team: string, id: string, at: number) => [
  {
    Update: {
      TableName: table,
      Key: { pk: tokenPk(id), sk: TOKEN_SK },
      UpdateExpression: "SET revoked_at = :at",
      ConditionExpression: "attribute_exists(pk) AND #team = :team AND attribute_not_exists(revoked_at)",
      ExpressionAttributeNames: { "#team": "team" },
      ExpressionAttributeValues: { ":at": at, ":team": team },
    },
  },
  { Delete: { TableName: table, Key: { pk: teamPk(team), sk: memberSk(tokenPrincipal(id)) } } },
];

/** Attempts for a transaction that DynamoDB cancels for a conflict with another write on the same item. */
export const TX_CONFLICT_ATTEMPTS = 5;
const TX_CONFLICT_BASE_DELAY_MS = 20;
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const cancellationReasons = (e: unknown) =>
  e instanceof TransactionCanceledException ? (e.CancellationReasons ?? []) : [];

/**
 * Sends a transaction that DynamoDB can cancel with TransactionConflict when another write
 * touches the same item. The SDK does not retry a cancelled transaction; this does, a
 * bounded number of times with jittered exponential backoff.
 * A cancellation for any other reason is thrown at once for the caller to classify.
 */
async function transactWithRetry(
  db: DynamoDBDocumentClient,
  sleep: (ms: number) => Promise<void>,
  input: ConstructorParameters<typeof TransactWriteCommand>[0],
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await db.send(new TransactWriteCommand(input));
      return;
    } catch (e) {
      const reasons = cancellationReasons(e);
      const conflictOnly =
        reasons.some((r) => r.Code === "TransactionConflict") &&
        reasons.every((r) => r.Code === "TransactionConflict" || r.Code === "None");
      if (!conflictOnly || attempt >= TX_CONFLICT_ATTEMPTS) throw e;
      const cap = TX_CONFLICT_BASE_DELAY_MS * 2 ** (attempt - 1);
      await sleep(cap / 2 + Math.random() * (cap / 2));
    }
  }
}

export class DynamoTokenStore implements TokenStore {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly sleep: (ms: number) => Promise<void> = realSleep,
  ) {}

  /** Whether the team item is a tombstone; an absent item is not one. */
  private async tombstoned(team: string): Promise<boolean> {
    const r = await this.db.send(
      new GetCommand({ TableName: this.table, Key: { pk: teamPk(team), sk: TEAM_SK }, ConsistentRead: true }),
    );
    return r.Item?.deleted_at !== undefined;
  }

  async issueToken(t: TokenRecord, maxLive: number): Promise<"created" | "limit" | "gone"> {
    const principal = tokenPrincipal(t.id);
    try {
      await transactWithRetry(this.db, this.sleep, {
        TransactItems: [
          {
            Put: {
              TableName: this.table,
              Item: { pk: tokenPk(t.id), sk: TOKEN_SK, ...tokenItem(t) },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
          {
            Put: {
              TableName: this.table,
              Item: { pk: teamPk(t.team), sk: memberSk(principal), gsi1pk: principal, gsi1sk: t.team },
            },
          },
          {
            Update: {
              TableName: this.table,
              Key: { pk: teamPk(t.team), sk: TEAM_SK },
              UpdateExpression: "SET live_tokens = if_not_exists(live_tokens, :zero) + :one",
              // A deleted team's tombstone refuses it in the same transaction, so no token is minted after delete.
              ConditionExpression:
                "attribute_exists(pk) AND attribute_not_exists(deleted_at) AND (attribute_not_exists(live_tokens) OR live_tokens < :max)",
              ExpressionAttributeValues: { ":zero": 0, ":one": 1, ":max": maxLive },
            },
          },
        ],
      });
      return "created";
    } catch (e) {
      // Only the team's live-token condition is expected to fail, and that failure is the
      // answer even when the token row also conflicted. A failed condition on the token
      // row itself (an id collision) or anything else is a fault.
      const reasons = cancellationReasons(e);
      const tokenRow = reasons[0]?.Code;
      if (
        reasons[2]?.Code === "ConditionalCheckFailed" &&
        (tokenRow === "None" || tokenRow === "TransactionConflict")
      ) {
        // A tombstone is final, so reading it after the refusal tells the two reasons apart.
        return (await this.tombstoned(t.team)) ? "gone" : "limit";
      }
      throw e;
    }
  }

  async getToken(id: string): Promise<TokenRecord | null> {
    const r = await this.db.send(
      new GetCommand({ TableName: this.table, Key: { pk: tokenPk(id), sk: TOKEN_SK }, ConsistentRead: true }),
    );
    if (!r.Item) return null;
    const token = toToken(r.Item as TokenItem);
    // A token of a deleted team stops authenticating when the tombstone commits, whatever revocation has reached.
    return (await this.tombstoned(token.team)) ? null : token;
  }

  async listTokens(team: string): Promise<TokenRecord[]> {
    const ids: string[] = [];
    const prefix = memberSk(tokenPrincipal(""));
    let start: Record<string, any> | undefined;
    do {
      const r = await this.db.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: { ":pk": teamPk(team), ":prefix": prefix },
          ConsistentRead: true,
          ExclusiveStartKey: start,
        }),
      );
      for (const i of r.Items ?? []) ids.push(String(i.sk).slice(prefix.length));
      start = r.LastEvaluatedKey;
    } while (start);
    const out: TokenRecord[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      let request: Record<string, any> | undefined = {
        [this.table]: {
          Keys: ids.slice(i, i + 100).map((id) => ({ pk: tokenPk(id), sk: TOKEN_SK })),
          ConsistentRead: true,
        },
      };
      while (request && Object.keys(request).length) {
        const r: any = await this.db.send(new BatchGetCommand({ RequestItems: request }));
        for (const item of r.Responses?.[this.table] ?? []) out.push(toToken(item as TokenItem));
        request = r.UnprocessedKeys;
      }
    }
    return out
      .filter((t) => t.team === team && t.revokedAt === null)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  async revokeToken(team: string, id: string, at: number): Promise<"revoked" | "not_found"> {
    // A key must stay within DynamoDB's limits; no real token has another shape.
    if (!TOKEN_ID.test(id)) return "not_found";
    try {
      await transactWithRetry(this.db, this.sleep, {
        TransactItems: [
          ...revokeTokenWrites(this.table, team, id, at),
          {
            Update: {
              TableName: this.table,
              Key: { pk: teamPk(team), sk: TEAM_SK },
              UpdateExpression: "SET live_tokens = live_tokens - :one",
              ConditionExpression: "live_tokens > :zero",
              ExpressionAttributeValues: { ":one": 1, ":zero": 0 },
            },
          },
        ],
      });
      return "revoked";
    } catch (e) {
      const reasons = cancellationReasons(e);
      if (reasons[0]?.Code === "ConditionalCheckFailed") return "not_found";
      throw e;
    }
  }
}

const toBilling = (i: Record<string, any>): BillingRecord => ({
  team: String(i.team ?? String(i.pk).slice("BILLING#".length)),
  customerId: i.customer_id ?? null,
  ownerSubscriptionId: i.owner_subscription_id ?? null,
  ownerStatus: i.owner_status ?? null,
  plan: i.plan ?? null,
  basePlan: i.base_plan ?? null,
  baseLimit: i.base_limit ?? null,
  currentPeriodEnd: i.current_period_end ?? null,
  cancelsAt: i.cancels_at ?? null,
  billingEmail: i.billing_email ?? null,
  currentAttemptId: i.current_attempt_id ?? null,
  pendingActions: JSON.parse(String(i.pending_actions ?? "[]")) as PendingAction[],
  version: Number(i.version ?? 0),
});

// Nulls are left out of stored items (removeUndefinedValues), so an absent attribute reads back as null.
const opt = <T>(v: T | null): T | undefined => (v === null ? undefined : v);

const billingItem = (b: BillingRecord, version: number) => ({
  pk: billingPk(b.team),
  sk: BILLING_SK,
  team: b.team,
  customer_id: opt(b.customerId),
  owner_subscription_id: opt(b.ownerSubscriptionId),
  owner_status: opt(b.ownerStatus),
  plan: opt(b.plan),
  base_plan: opt(b.basePlan),
  base_limit: opt(b.baseLimit),
  current_period_end: opt(b.currentPeriodEnd),
  cancels_at: opt(b.cancelsAt),
  billing_email: opt(b.billingEmail),
  current_attempt_id: opt(b.currentAttemptId),
  pending_actions: b.pendingActions.length ? JSON.stringify(b.pendingActions) : undefined,
  version,
});

const toAttempt = (i: Record<string, any>): Attempt => ({
  id: String(i.id),
  team: String(i.team),
  state: i.state as AttemptState,
  plan: String(i.plan),
  request: JSON.parse(String(i.request ?? "{}")) as Record<string, string>,
  sessionId: i.session_id ?? null,
  url: i.url ?? null,
  expiresAt: i.expires_at ?? null,
  subscriptionId: i.subscription_id ?? null,
  reservedAt: Number(i.reserved_at),
  createdBy: String(i.created_by),
  updatedAt: Number(i.updated_at),
  ttl: i.ttl ?? null,
});

const attemptItem = (a: Attempt) => ({
  pk: billingPk(a.team),
  sk: attemptSk(a.id),
  id: a.id,
  team: a.team,
  state: a.state,
  plan: a.plan,
  request: JSON.stringify(a.request),
  session_id: opt(a.sessionId),
  url: opt(a.url),
  expires_at: opt(a.expiresAt),
  subscription_id: opt(a.subscriptionId),
  reserved_at: a.reservedAt,
  created_by: a.createdBy,
  updated_at: a.updatedAt,
  ttl: opt(a.ttl),
});

const toCleanup = (i: Record<string, any>): CleanupRow => ({
  subscriptionId: String(i.sk),
  team: String(i.team),
  attemptId: i.attempt_id ?? null,
  invoiceId: i.invoice_id ?? null,
  paymentIntentId: i.payment_intent_id ?? null,
  amount: i.amount ?? null,
  canceled: i.canceled === true,
  refundIds: (i.refund_ids ?? []) as string[],
  refunded: i.refunded === true,
  state: i.state as CleanupState,
  failures: Number(i.failures ?? 0),
  lastError: i.last_error ?? null,
  createdAt: Number(i.created_at),
  reopenedAt: i.reopened_at ?? null,
  version: Number(i.version ?? 0),
});

const cleanupItem = (c: CleanupRow) => ({
  pk: CLEANUP_PK,
  sk: c.subscriptionId,
  team: c.team,
  attempt_id: opt(c.attemptId),
  invoice_id: opt(c.invoiceId),
  payment_intent_id: opt(c.paymentIntentId),
  amount: opt(c.amount),
  canceled: c.canceled,
  refund_ids: c.refundIds,
  refunded: c.refunded,
  state: c.state,
  failures: c.failures,
  last_error: opt(c.lastError),
  created_at: c.createdAt,
  reopened_at: opt(c.reopenedAt),
  version: c.version,
});

const CLEANUP_FIELDS: Record<keyof CleanupPatch, string> = {
  invoiceId: "invoice_id",
  paymentIntentId: "payment_intent_id",
  amount: "amount",
  canceled: "canceled",
  refundIds: "refund_ids",
  refunded: "refunded",
  state: "state",
  failures: "failures",
  lastError: "last_error",
  reopenedAt: "reopened_at",
};

/** How many times deleteKeys sends a batch's unprocessed keys, and the first backoff cap between sends. */
const BATCH_DELETE_ATTEMPTS = 8;
const BATCH_DELETE_BASE_DELAY_MS = 50;

/**
 * Deletes the keys, 25 to a batch and one batch after the other, sending unprocessed keys again after a jittered,
 * doubling wait, up to BATCH_DELETE_ATTEMPTS sends a batch. Throws when keys are still unprocessed after the last.
 */
async function deleteKeys(
  db: DynamoDBDocumentClient,
  sleep: (ms: number) => Promise<void>,
  table: string,
  keys: Record<string, unknown>[],
): Promise<void> {
  for (let i = 0; i < keys.length; i += 25) {
    let request: Record<string, any> | undefined = {
      [table]: keys.slice(i, i + 25).map((Key) => ({ DeleteRequest: { Key } })),
    };
    for (let attempt = 1; request && Object.keys(request).length; attempt++) {
      if (attempt > BATCH_DELETE_ATTEMPTS) {
        throw new Error(`${table}: keys still unprocessed after ${BATCH_DELETE_ATTEMPTS} batch deletes`);
      }
      if (attempt > 1) {
        const cap = BATCH_DELETE_BASE_DELAY_MS * 2 ** (attempt - 2);
        await sleep(cap / 2 + Math.random() * (cap / 2));
      }
      const w: any = await db.send(new BatchWriteCommand({ RequestItems: request }));
      request = w.UnprocessedItems;
    }
  }
}

/**
 * Deletes every item a query finds that `keep` does not keep, page by page, through deleteKeys. Returns how many. A
 * failure partway leaves the rest for a repeat, which finds only what is left, and so does `stop`, asked after a page.
 */
async function deleteQueried(
  db: DynamoDBDocumentClient,
  sleep: (ms: number) => Promise<void>,
  table: string,
  input: Omit<QueryCommandInput, "TableName" | "ExclusiveStartKey">,
  keyOf: (item: Record<string, any>) => Record<string, unknown>,
  keep: (item: Record<string, any>) => boolean = () => false,
  stop: () => boolean = () => false,
): Promise<number> {
  let n = 0;
  let start: Record<string, any> | undefined;
  do {
    const r = await db.send(
      new QueryCommand({ ...input, TableName: table, ExclusiveStartKey: start, ConsistentRead: true }),
    );
    const keys = (r.Items ?? []).filter((i) => !keep(i)).map(keyOf);
    await deleteKeys(db, sleep, table, keys);
    n += keys.length;
    start = r.LastEvaluatedKey;
  } while (start && !stop());
  return n;
}

/** The condition that the billing item is still at `version` (absent, for version 0). */
const versionCondition = (version: number) =>
  version === 0
    ? { ConditionExpression: "attribute_not_exists(pk)" }
    : { ConditionExpression: "version = :v", ExpressionAttributeValues: { ":v": version } };

/** A transaction cancelled for a failed condition, or for a conflict that outlasted the retries. */
const lostCondition = (e: unknown) =>
  cancellationReasons(e).some((r) => r.Code === "ConditionalCheckFailed" || r.Code === "TransactionConflict");

export class DynamoBillingStore implements BillingStore {
  constructor(
    private readonly db: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly sleep: (ms: number) => Promise<void> = realSleep,
  ) {}

  async get(team: string): Promise<BillingRecord> {
    const r = await this.db.send(
      new GetCommand({ TableName: this.table, Key: { pk: billingPk(team), sk: BILLING_SK }, ConsistentRead: true }),
    );
    return r.Item ? toBilling(r.Item) : emptyBilling(team);
  }

  async syncState(team: string) {
    // One transactional read, so the plan read as a takeover's base is the plan at the billing version read.
    const r = await this.db.send(
      new TransactGetCommand({
        TransactItems: [
          { Get: { TableName: this.table, Key: { pk: billingPk(team), sk: BILLING_SK } } },
          {
            Get: {
              TableName: this.table,
              Key: { pk: teamPk(team), sk: TEAM_SK },
              ProjectionExpression: "#plan, #limit, deleted_at",
              ExpressionAttributeNames: { "#plan": "plan", "#limit": "limit" },
            },
          },
        ],
      }),
    );
    const [b, t] = (r.Responses ?? []).map((x) => x?.Item);
    // A tombstone is no team: a sync for a deleted team (a cancellation webhook after DELETE /v1/me) changes nothing.
    return {
      billing: b ? toBilling(b) : emptyBilling(team),
      team:
        t && t.deleted_at === undefined
          ? { plan: String(t.plan), limit: (t.limit as number | null | undefined) ?? null }
          : null,
    };
  }

  async getAttempt(team: string, id: string): Promise<Attempt | null> {
    if (!ATTEMPT_ID.test(id)) return null;
    const r = await this.db.send(
      new GetCommand({ TableName: this.table, Key: { pk: billingPk(team), sk: attemptSk(id) }, ConsistentRead: true }),
    );
    return r.Item ? toAttempt(r.Item) : null;
  }

  async setCustomer(team: string, customerId: string): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      const b = await this.get(team);
      if (b.customerId) return b.customerId;
      const cond = versionCondition(b.version);
      try {
        await this.db.send(
          new UpdateCommand({
            TableName: this.table,
            Key: { pk: billingPk(team), sk: BILLING_SK },
            UpdateExpression: "SET team = :team, customer_id = :c, version = :next",
            ConditionExpression: `(${cond.ConditionExpression}) AND attribute_not_exists(customer_id)`,
            ExpressionAttributeValues: {
              ...cond.ExpressionAttributeValues,
              ":team": team,
              ":c": customerId,
              ":next": b.version + 1,
            },
          }),
        );
        return customerId;
      } catch (e) {
        // Another write moved the version or stored a Customer first: read again.
        if (!(e instanceof ConditionalCheckFailedException) || attempt >= TX_CONFLICT_ATTEMPTS) throw e;
      }
    }
  }

  async clearBillingEmail(team: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const b = await this.get(team);
      if (b.version === 0 || b.billingEmail === null) return;
      const cond = versionCondition(b.version);
      try {
        await this.db.send(
          new UpdateCommand({
            TableName: this.table,
            Key: { pk: billingPk(team), sk: BILLING_SK },
            UpdateExpression: "REMOVE billing_email SET version = :next",
            ConditionExpression: cond.ConditionExpression,
            ExpressionAttributeValues: { ...cond.ExpressionAttributeValues, ":next": b.version + 1 },
          }),
        );
        return;
      } catch (e) {
        // Another write moved the version: read again.
        if (!(e instanceof ConditionalCheckFailedException) || attempt >= TX_CONFLICT_ATTEMPTS) throw e;
      }
    }
  }

  async reserve(a: NewAttempt, expectedVersion: number): Promise<"reserved" | "conflict" | "blocked" | "gone"> {
    if (!ATTEMPT_ID.test(a.id)) throw new Error(`attempt id ${JSON.stringify(a.id)} is invalid`);
    // The invariant is enforced here, not left to the caller: no reservation over a live owner or a live attempt.
    // The owner is fenced by the version condition (every owner change advances it); the current attempt by a
    // condition that it is terminal, which no transition leaves.
    const b = await this.get(a.team);
    if (b.version !== expectedVersion) return "conflict";
    const current = b.currentAttemptId === null ? null : await this.getAttempt(a.team, b.currentAttemptId);
    if ((b.ownerSubscriptionId !== null && isLive(b.ownerStatus)) || (current && !isTerminal(current.state)))
      return "blocked";
    const cond = versionCondition(expectedVersion);
    const terminal = [...TERMINAL_STATES];
    const currentFence = current
      ? [
          {
            ConditionCheck: {
              TableName: this.table,
              Key: { pk: billingPk(a.team), sk: attemptSk(current.id) },
              ConditionExpression: `#state IN (${terminal.map((_, i) => `:t${i}`).join(", ")})`,
              ExpressionAttributeNames: { "#state": "state" },
              ExpressionAttributeValues: Object.fromEntries(terminal.map((t, i) => [`:t${i}`, t])),
            },
          },
        ]
      : [];
    const row: Attempt = {
      ...a,
      state: "reserving",
      sessionId: null,
      url: null,
      expiresAt: null,
      subscriptionId: null,
      updatedAt: a.reservedAt,
      ttl: null,
    };
    try {
      await transactWithRetry(this.db, this.sleep, {
        TransactItems: [
          {
            Update: {
              TableName: this.table,
              Key: { pk: billingPk(a.team), sk: BILLING_SK },
              UpdateExpression: "SET team = :team, current_attempt_id = :id, version = :next",
              ...cond,
              ExpressionAttributeValues: {
                ...cond.ExpressionAttributeValues,
                ":team": a.team,
                ":id": a.id,
                ":next": expectedVersion + 1,
              },
            },
          },
          {
            Put: {
              TableName: this.table,
              Item: attemptItem(row),
              ConditionExpression: "attribute_not_exists(sk)",
            },
          },
          ...currentFence,
          // No Checkout for a deleted team: a delete that commits first leaves a tombstone this refuses on. (An absent
          // team item passes; only a tombstone fails.)
          {
            ConditionCheck: {
              TableName: this.table,
              Key: { pk: teamPk(a.team), sk: TEAM_SK },
              ConditionExpression: "attribute_not_exists(deleted_at)",
            },
          },
        ],
      });
      return "reserved";
    } catch (e) {
      const reasons = cancellationReasons(e);
      if (reasons[reasons.length - 1]?.Code === "ConditionalCheckFailed") return "gone";
      if (lostCondition(e)) return "conflict";
      throw e;
    }
  }

  /** The Update that moves an attempt row from `from` to the state and fields in `next`. */
  private transitionUpdate(team: string, from: AttemptState, next: Attempt) {
    const set: Record<string, unknown> = {
      state: next.state,
      updated_at: next.updatedAt,
      session_id: opt(next.sessionId),
      url: opt(next.url),
      expires_at: opt(next.expiresAt),
      subscription_id: opt(next.subscriptionId),
      ttl: opt(next.ttl),
    };
    const fields = Object.entries(set).filter(([, v]) => v !== undefined);
    return {
      TableName: this.table,
      Key: { pk: billingPk(team), sk: attemptSk(next.id) },
      UpdateExpression: "SET " + fields.map(([k]) => `#${k} = :${k}`).join(", "),
      ConditionExpression: "#state = :from",
      ExpressionAttributeNames: Object.fromEntries(fields.map(([k]) => [`#${k}`, k])),
      ExpressionAttributeValues: { ...Object.fromEntries(fields.map(([k, v]) => [`:${k}`, v])), ":from": from },
    };
  }

  async transitionAttempt(
    team: string,
    id: string,
    from: AttemptState,
    to: AttemptState,
    fields: AttemptFields,
    now: number,
  ): Promise<TransitionOutcome> {
    if (!routeMayTransition(from, to)) throw new AttemptTransitionError(from, to);
    const current = await this.getAttempt(team, id);
    if (!current || current.state !== from) return { ok: false, attempt: current };
    const next = transitioned(current, to, fields, now);
    try {
      await this.db.send(new UpdateCommand(this.transitionUpdate(team, from, next)));
      return { ok: true, attempt: next };
    } catch (e) {
      if (!(e instanceof ConditionalCheckFailedException)) throw e;
      return { ok: false, attempt: await this.getAttempt(team, id) };
    }
  }

  async commitSync(team: string, { expectedVersion, decision, now }: SyncCommit): Promise<"committed" | "conflict"> {
    const { billing, team: plan, attempt, cleanup, fences } = decision;
    if (billing.team !== team) throw new Error("billing record is for another team");
    if (attempt && !syncMayTransition(attempt.from, attempt.to))
      throw new AttemptTransitionError(attempt.from, attempt.to);
    if (fences.some((f) => f.id === attempt?.id)) throw new Error("an attempt is both moved and fenced");
    const items: NonNullable<ConstructorParameters<typeof TransactWriteCommand>[0]["TransactItems"]> = [
      {
        Put: {
          TableName: this.table,
          Item: billingItem(billing, expectedVersion + 1),
          ...versionCondition(expectedVersion),
        },
      },
    ];
    if (plan)
      items.push({
        Update: {
          TableName: this.table,
          Key: { pk: teamPk(team), sk: TEAM_SK },
          UpdateExpression: "SET #plan = :plan, #limit = :limit",
          // Never onto a tombstone: the sync then reads again and finds no team.
          ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(deleted_at)",
          ExpressionAttributeNames: { "#plan": "plan", "#limit": "limit" },
          ExpressionAttributeValues: { ":plan": plan.plan, ":limit": plan.limit },
        },
      });
    if (attempt) {
      const row = await this.getAttempt(team, attempt.id);
      if (!row || row.state !== attempt.from) return "conflict";
      items.push({
        Update: this.transitionUpdate(team, attempt.from, transitioned(row, attempt.to, attempt.fields, now)),
      });
    }
    for (const f of fences)
      items.push({
        ConditionCheck: {
          TableName: this.table,
          Key: { pk: billingPk(team), sk: attemptSk(f.id) },
          ConditionExpression: "#state = :state",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":state": f.state },
        },
      });
    if (cleanup)
      items.push({
        Put: { TableName: this.table, Item: cleanupItem(cleanup), ConditionExpression: "attribute_not_exists(sk)" },
      });
    try {
      await transactWithRetry(this.db, this.sleep, { TransactItems: items });
      return "committed";
    } catch (e) {
      if (lostCondition(e)) return "conflict";
      throw e;
    }
  }

  async completeAction(team: string, action: PendingAction): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const b = await this.get(team);
      if (!b.pendingActions.some((x) => sameAction(x, action))) return;
      const rest = b.pendingActions.filter((x) => !sameAction(x, action));
      try {
        await this.db.send(
          new UpdateCommand({
            TableName: this.table,
            Key: { pk: billingPk(team), sk: BILLING_SK },
            UpdateExpression: rest.length
              ? "SET pending_actions = :rest, version = :next"
              : "REMOVE pending_actions SET version = :next",
            ConditionExpression: "version = :v",
            ExpressionAttributeValues: {
              ":v": b.version,
              ":next": b.version + 1,
              ...(rest.length ? { ":rest": JSON.stringify(rest) } : {}),
            },
          }),
        );
        return;
      } catch (e) {
        if (!(e instanceof ConditionalCheckFailedException) || attempt >= TX_CONFLICT_ATTEMPTS) throw e;
      }
    }
  }

  async getCleanup(subscriptionId: string): Promise<CleanupRow | null> {
    const r = await this.db.send(
      new GetCommand({ TableName: this.table, Key: { pk: CLEANUP_PK, sk: subscriptionId }, ConsistentRead: true }),
    );
    return r.Item ? toCleanup(r.Item) : null;
  }

  async openCleanups(): Promise<CleanupRow[]> {
    const out: CleanupRow[] = [];
    let start: Record<string, any> | undefined;
    do {
      const r = await this.db.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "pk = :pk",
          FilterExpression: "#state = :open",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":pk": CLEANUP_PK, ":open": "open" },
          ConsistentRead: true,
          ExclusiveStartKey: start,
        }),
      );
      out.push(...(r.Items ?? []).map(toCleanup));
      start = r.LastEvaluatedKey;
    } while (start);
    return out;
  }

  async sweepCursor(): Promise<string | null> {
    const r = await this.db.send(
      new GetCommand({ TableName: this.table, Key: { pk: CLEANUP_PK, sk: SWEEP_CURSOR_SK }, ConsistentRead: true }),
    );
    return typeof r.Item?.after === "string" ? r.Item.after : null;
  }

  // UpdateItem, not PutItem: the sweeper's role is granted GetItem, Query and UpdateItem on this partition only.
  async setSweepCursor(subscriptionId: string | null): Promise<void> {
    await this.db.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { pk: CLEANUP_PK, sk: SWEEP_CURSOR_SK },
        UpdateExpression: subscriptionId === null ? "REMOVE #after" : "SET #after = :after",
        ExpressionAttributeNames: { "#after": "after" },
        ...(subscriptionId === null ? {} : { ExpressionAttributeValues: { ":after": subscriptionId } }),
      }),
    );
  }

  async updateCleanup(
    subscriptionId: string,
    expected: { state: CleanupState; version: number },
    patch: CleanupPatch,
  ): Promise<"updated" | "conflict"> {
    const from = expected.state;
    if (!cleanupMayMove(from, patch.state ?? from)) throw new Error(`cleanup cannot move ${from} -> ${patch.state}`);
    const set = (Object.keys(patch) as (keyof CleanupPatch)[]).filter((k) => patch[k] !== undefined);
    const values: Record<string, unknown> = { ":from": from, ":v": expected.version, ":next": expected.version + 1 };
    const names: Record<string, string> = { "#state": "state", "#version": "version" };
    for (const k of set) {
      names[`#${k}`] = CLEANUP_FIELDS[k];
      values[`:${k}`] = patch[k];
    }
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: CLEANUP_PK, sk: subscriptionId },
          UpdateExpression: "SET " + [...set.map((k) => `#${k} = :${k}`), "#version = :next"].join(", "),
          ConditionExpression: "#state = :from AND #version = :v",
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
        }),
      );
      return "updated";
    } catch (e) {
      if (e instanceof ConditionalCheckFailedException) return "conflict";
      throw e;
    }
  }
}

/**
 * Feedback in the teams table. One transaction per submission: the day's counter item gains one on
 * condition that it is under the limit, and the submission item is put on condition that it is new. Both carry the
 * table's TTL attribute, so neither accumulates. A gap is the exception: its item has no TTL and is kept,
 * and its own day counter, which does expire, is added to after the put, outside any transaction.
 */
export class DynamoFeedbackStore implements FeedbackStore {
  constructor(
    private db: DynamoDBDocumentClient,
    private table: string,
    private sleep: (ms: number) => Promise<void> = realSleep,
  ) {}

  async submit(r: FeedbackRecord, maxPerDay: number): Promise<"stored" | "limit"> {
    const day = feedbackDay(r.createdAt);
    try {
      await transactWithRetry(this.db, this.sleep, {
        TransactItems: [
          {
            Update: {
              TableName: this.table,
              Key: { pk: feedbackPk(r.team), sk: `DAY#${day}` },
              UpdateExpression: "ADD #n :one SET #ttl = :ttl",
              ConditionExpression: "attribute_not_exists(#n) OR #n < :max",
              ExpressionAttributeNames: { "#n": "count", "#ttl": "ttl" },
              ExpressionAttributeValues: { ":one": 1, ":max": maxPerDay, ":ttl": dayCounterTtl(day) },
            },
          },
          {
            Put: {
              TableName: this.table,
              Item: { ...feedbackItem(r), ttl: Math.floor((r.createdAt + FEEDBACK_RETENTION_DAYS * DAY) / 1000) },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
        ],
      });
      return "stored";
    } catch (e) {
      if (cancellationReasons(e)[0]?.Code === "ConditionalCheckFailed") return "limit";
      throw e;
    }
  }

  async submitGap(r: FeedbackRecord): Promise<number | { failed: unknown }> {
    const day = feedbackDay(r.createdAt);
    // Kept indefinitely: no ttl. The record matters more than the count, so it is written first. Unconditional: the id
    // is random, so an SDK retry after a lost response rewrites this same item instead of failing a stored gap.
    await this.db.send(
      new PutCommand({
        TableName: this.table,
        Item: feedbackItem(r),
      }),
    );
    try {
      const out = await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk: feedbackPk(r.team), sk: `GAPDAY#${day}` },
          UpdateExpression: "ADD #n :one SET #ttl = :ttl",
          ExpressionAttributeNames: { "#n": "count", "#ttl": "ttl" },
          ExpressionAttributeValues: { ":one": 1, ":ttl": dayCounterTtl(day) },
          ReturnValues: "UPDATED_NEW",
        }),
      );
      return Number(out.Attributes?.count);
    } catch (e) {
      return { failed: e };
    }
  }

  async deleteSubmissions(team: string, submittedBy: string | null): Promise<number> {
    return deleteQueried(
      this.db,
      this.sleep,
      this.table,
      {
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :s)",
        ExpressionAttributeValues: { ":pk": feedbackPk(team), ":s": "SUBMISSION#" },
        ProjectionExpression: "pk, sk, submitted_by",
      },
      (i) => ({ pk: i.pk, sk: i.sk }),
      (i) => submittedBy !== null && i.submitted_by !== submittedBy,
    );
  }
}

export class DynamoStores implements Stores {
  readonly feedback: DynamoFeedbackStore;
  readonly teams: DynamoTeamStore;
  readonly billing: DynamoBillingStore;
  readonly tokens: DynamoTokenStore;
  readonly plans: DynamoPlanStore;
  readonly links: DynamoLinkStore;
  readonly alerts: DynamoAlertStore;
  readonly compileStatus: DynamoCompileStatusStore;
  readonly engineStatus: DynamoEngineStatusStore;
  constructor(db: DynamoDBDocumentClient, tables: DynamoTables) {
    this.feedback = new DynamoFeedbackStore(db, tables.teams);
    this.teams = new DynamoTeamStore(db, tables.teams);
    this.billing = new DynamoBillingStore(db, tables.teams);
    this.tokens = new DynamoTokenStore(db, tables.teams);
    this.plans = new DynamoPlanStore(db, tables.plans);
    this.links = new DynamoLinkStore(db, tables.plans);
    this.alerts = new DynamoAlertStore(db, tables.alerts);
    this.compileStatus = new DynamoCompileStatusStore(db, tables.teams);
    this.engineStatus = new DynamoEngineStatusStore(db, tables.teams);
  }
}
