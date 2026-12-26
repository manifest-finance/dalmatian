// In-memory stores for tests and local runs. State is public so tests can
// arrange scenarios directly, as the mock's tests did with mock.state.
import {
  assertChannelFields,
  assertTeamFields,
  MAX_CHANNELS_PER_TEAM,
  MAX_MONITOR_SET_BYTES,
  monitorSetBytes,
} from "../domain/limits.js";
import { feedbackDay, type FeedbackRecord } from "../domain/feedback.js";
import {
  isLastOwner,
  isMemberOf,
  isOwner,
  mayRemove,
  type Actor,
  type InviteRecord,
  type MemberRecord,
  type Role,
} from "../domain/teams.js";
import { tokenPrincipal, type TokenRecord } from "../domain/tokens.js";
import { laterDate, oldestKeptAlert } from "../domain/alert-retention.js";
import type { Alert, Channel, Monitor, Team } from "../domain/types.js";
import { isDue, isExpired, isUnclaimed } from "../domain/unclaimed.js";
import { userPrincipal } from "../auth/verifier.js";
import {
  ATTEMPT_ID,
  AttemptTransitionError,
  cleanupMayMove,
  emptyBilling,
  isLive,
  isTerminal,
  sameAction,
  routeMayTransition,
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
import {
  changedFunctionAddresses,
  withTeamFunctions,
  type AddressKey,
  type SharedFunctions,
} from "../compiler/declarations.js";
import { RejectionConflict, type RejectionState, type RejectionStore } from "../compiler/rejections.js";
import {
  BillingManagedError,
  cappedStatus,
  TEST_SEND_WINDOW_MS,
  versionNumber,
  type AddChannelOutcome,
  type BillingStore,
  type FeedbackStore,
  type SyncCommit,
  type TransitionOutcome,
  type AlertStore,
  type AlertSummary,
  type ApplyOutcome,
  type ChannelLink,
  type ChannelRoute,
  type CompileFence,
  type CompileStatus,
  type CompileStatusStore,
  type EngineStatusRecord,
  type EngineStatusStore,
  type PlanRecord,
  type LinkStore,
  type PlanStore,
  type Stores,
  type TeamAdmin,
  type TeamStore,
  type TokenStore,
} from "./types.js";

export interface MemoryChannel extends Channel {
  secret: string;
}
export interface MemoryTeam {
  slug: string;
  name: string;
  plan: string;
  limit: number | null;
  members: string[];
  revision: number;
  monitors: Monitor[];
  channels: MemoryChannel[];
  /** Roles of members added through team management; a member with no entry is an owner. */
  roles?: Record<string, { role: Role; label: string | null; addedAt: number }>;
  /** The user id of the person who created the team through POST /v1/teams, or who claimed it. */
  createdBy?: string;
  /** Epoch ms; set only while the team is unclaimed. */
  claimBy?: number;
  deleteAt?: number;
}

const clone = <T>(v: T): T => structuredClone(v);
const view = (t: MemoryTeam): Team => ({
  slug: t.slug,
  name: t.name,
  plan: t.plan,
  limit: t.limit,
  revision: t.revision,
  monitors: clone(t.monitors),
  channels: t.channels.map(({ name, type }) => ({ name, type })),
  ...(t.claimBy === undefined ? {} : { claimBy: t.claimBy }),
  ...(t.deleteAt === undefined ? {} : { deleteAt: t.deleteAt }),
});

export class MemoryTeamStore implements TeamStore, TeamAdmin {
  readonly teams = new Map<string, MemoryTeam>();
  /** Billing items by team; MemoryBillingStore shares this map, and putTeam checks and advances them. */
  readonly billing = new Map<string, BillingRecord>();
  /** Open and expired invites by id; redeemed and revoked ones are removed. */
  readonly invites = new Map<string, InviteRecord>();
  /** Slugs of deleted teams, which stay taken (the DynamoDB store keeps a tombstone). */
  readonly deleted = new Set<string>();
  /** Unclaimed teams the sweep removed, by slug: when, until removalDone. */
  private readonly removals = new Map<string, number>();
  /** Members of deleted teams that clearDeletedTeam has not removed yet. */
  private readonly leftovers = new Map<string, string[]>();
  /** Tokens by id; MemoryTokenStore shares this map, and the unclaimed-team writes check and write it. */
  readonly tokens = new Map<string, TokenRecord>();
  /** Sign-ups per IP window key, and the live unclaimed teams: the DynamoDB store's counter items. */
  readonly signups = new Map<string, number>();
  unclaimed = 0;

  private find(slug: string): MemoryTeam | undefined {
    return this.teams.get(slug);
  }

  async createTeam(
    t: { slug: string; name: string; plan: string; limit: number | null },
    owner: string,
    creator: string,
    maxCreated: number,
    at: number,
  ): Promise<"created" | "exists" | "limit"> {
    assertTeamFields(t);
    if (this.teams.has(t.slug) || this.deleted.has(t.slug)) return "exists";
    if ([...this.teams.values()].filter((x) => x.createdBy === creator).length >= maxCreated) return "limit";
    this.teams.set(t.slug, {
      ...t,
      members: [owner],
      revision: 0,
      monitors: [],
      channels: [],
      roles: { [owner]: { role: "owner", label: null, addedAt: at } },
      createdBy: creator,
    });
    return "created";
  }

  // Each write below checks the actor and its other conditions and writes without awaiting in between, so the
  // authorization is as atomic as the DynamoDB store's membership-version fence.
  async renameTeam(slug: string, name: string, actor: Actor): Promise<"renamed" | "forbidden" | "not_found"> {
    const t = this.find(slug);
    if (!t) return "not_found";
    assertTeamFields({ ...t, name });
    if (!isOwner(this.memberRecords(t), actor)) return "forbidden";
    t.name = name;
    return "renamed";
  }

  async deleteTeam(
    slug: string,
    revision: number,
    billingVersion: number,
    actor: Actor,
    // The memory tombstone is the slug alone, so of `forget` only the billing email is left to drop here.
    opts: { forget?: boolean; onlyMember?: string } = {},
  ): Promise<"deleted" | "conflict" | "forbidden"> {
    const t = this.find(slug);
    const b = this.billing.get(slug) ?? emptyBilling(slug);
    if (!t || t.revision !== revision || t.monitors.length || b.version !== billingVersion) return "conflict";
    const members = this.memberRecords(t);
    if (!isOwner(members, actor)) return "forbidden";
    if (opts.onlyMember !== undefined && members.some((m) => m.principal !== opts.onlyMember)) return "conflict";
    if (b.version > 0)
      this.billing.set(slug, { ...b, version: b.version + 1, ...(opts.forget ? { billingEmail: null } : {}) });
    this.tombstone(slug);
    return "deleted";
  }

  private tombstone(slug: string): void {
    this.leftovers.set(slug, this.teams.get(slug)?.members ?? []);
    this.teams.delete(slug);
    this.deleted.add(slug);
  }

  async deletedTeams(principal: string, slugs: string[] = []): Promise<string[]> {
    const mine = [...this.leftovers].filter(([, members]) => members.includes(principal)).map(([slug]) => slug);
    return [...new Set([...mine, ...slugs.filter((s) => this.deleted.has(s))])].sort();
  }

  async clearDeletedTeam(slug: string): Promise<void> {
    if (this.deleted.has(slug)) {
      for (const [id, i] of this.invites) if (i.team === slug) this.invites.delete(id);
      this.leftovers.delete(slug);
    }
  }

  async createUnclaimedTeam(
    t: { slug: string; name: string; plan: string; limit: number; claimBy: number; deleteAt: number },
    token: TokenRecord,
    limits: { ipKey: string; ipMax: number; ipTtl: number; cap: number },
  ): Promise<"created" | "ip_limit" | "cap"> {
    assertTeamFields(t);
    if (this.teams.has(t.slug) || this.deleted.has(t.slug)) throw new Error(`team ${t.slug} exists`);
    if (this.tokens.has(token.id)) throw new Error(`token ${token.id} exists`);
    const ip = this.signups.get(limits.ipKey) ?? 0;
    if (ip >= limits.ipMax) return "ip_limit";
    if (this.unclaimed >= limits.cap) return "cap";
    this.signups.set(limits.ipKey, ip + 1);
    this.unclaimed += 1;
    this.teams.set(t.slug, { ...t, members: [tokenPrincipal(token.id)], revision: 0, monitors: [], channels: [] });
    this.tokens.set(token.id, { ...token });
    return "created";
  }

  async claimTeam(
    slug: string,
    tokenId: string,
    person: string,
    to: { plan: string; limit: number | null },
    maxCreated: number,
    at: number,
  ): Promise<"claimed" | "not_found" | "limit"> {
    const t = this.find(slug);
    const token = this.tokens.get(tokenId);
    if (!t || !isUnclaimed(t) || isExpired(t, at) || token?.team !== slug || token.revokedAt !== null) {
      return "not_found";
    }
    if ([...this.teams.values()].filter((x) => x.createdBy === person).length >= maxCreated) return "limit";
    for (const x of this.tokens.values()) if (x.team === slug && x.revokedAt === null) x.revokedAt = at;
    const owner = userPrincipal(person);
    t.members = [...t.members.filter((p) => !p.startsWith("token:")), owner];
    t.roles = { ...t.roles, [owner]: { role: "owner", label: null, addedAt: at } };
    t.createdBy = person;
    t.plan = to.plan;
    t.limit = to.limit;
    delete t.claimBy;
    delete t.deleteAt;
    this.unclaimed -= 1;
    this.advanceBilling({ slug, ...to }, this.billing.get(slug) ?? emptyBilling(slug));
    return "claimed";
  }

  async dueUnclaimed(now: number, max: number): Promise<Team[]> {
    return [...this.teams.values()]
      .filter((t) => isDue(t, now))
      .slice(0, max)
      .map(view);
  }

  async removeUnclaimedTeam(slug: string, revision: number, now: number): Promise<"removed" | "conflict"> {
    const t = this.find(slug);
    if (!t || !isDue(t, now) || t.revision !== revision || t.monitors.length) return "conflict";
    this.tombstone(slug);
    await this.clearDeletedTeam(slug);
    this.unclaimed -= 1;
    this.removals.set(slug, now);
    return "removed";
  }

  async pendingRemovals(): Promise<{ slug: string; deletedAt: number }[]> {
    return [...this.removals].map(([slug, deletedAt]) => ({ slug, deletedAt }));
  }

  async removalDone(slug: string): Promise<void> {
    this.removals.delete(slug);
  }

  private memberRecords(t: MemoryTeam): MemberRecord[] {
    return t.members
      .filter((p) => !p.startsWith("token:"))
      .map((p) => {
        const r = t.roles?.[p];
        return { principal: p, role: r?.role ?? null, label: r?.label ?? null, addedAt: r?.addedAt ?? null };
      })
      .sort((a, b) => (a.principal < b.principal ? -1 : a.principal > b.principal ? 1 : 0));
  }

  async members(slug: string): Promise<MemberRecord[]> {
    const t = this.find(slug);
    return t ? this.memberRecords(t) : [];
  }

  async setRole(
    slug: string,
    principal: string,
    role: Role,
    at: number,
    actor: Actor,
  ): Promise<"updated" | "not_found" | "last_owner" | "forbidden"> {
    const t = this.find(slug);
    const members = t ? this.memberRecords(t) : [];
    const m = members.find((x) => x.principal === principal);
    if (!t) return "not_found";
    if (!isOwner(members, actor)) return "forbidden";
    if (!m) return "not_found";
    if (role === "member" && isLastOwner(members, principal)) return "last_owner";
    t.roles = { ...t.roles, [principal]: { role, label: m.label, addedAt: m.addedAt ?? at } };
    return "updated";
  }

  async removeMember(
    slug: string,
    principal: string,
    actor: Actor,
  ): Promise<"removed" | "not_found" | "last_owner" | "forbidden"> {
    const t = this.find(slug);
    const members = t ? this.memberRecords(t) : [];
    if (!t) return "not_found";
    if (!mayRemove(members, actor, principal)) return "forbidden";
    if (!members.some((x) => x.principal === principal)) return "not_found";
    if (isLastOwner(members, principal)) return "last_owner";
    t.members = t.members.filter((p) => p !== principal);
    if (t.roles) delete t.roles[principal];
    return "removed";
  }

  async createInvite(
    invite: InviteRecord,
    maxOpen: number,
    now: number,
    actor: Actor,
  ): Promise<"created" | "limit" | "forbidden"> {
    const t = this.find(invite.team);
    if (!t) throw new Error(`unknown team ${invite.team}`);
    if (!isOwner(this.memberRecords(t), actor)) return "forbidden";
    if (this.invites.has(invite.id)) throw new Error(`invite ${invite.id} exists`);
    // Counted without awaiting, so the check and the write are one step, as the DynamoDB transaction is.
    const open = [...this.invites.values()].filter((i) => i.team === invite.team && i.expiresAt > now).length;
    if (open >= maxOpen) return "limit";
    this.invites.set(invite.id, { ...invite });
    return "created";
  }

  async listInvites(slug: string, now: number): Promise<InviteRecord[]> {
    return [...this.invites.values()]
      .filter((i) => i.team === slug && i.expiresAt > now)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map((i) => ({ ...i }));
  }

  async getInvite(id: string): Promise<InviteRecord | null> {
    const i = this.invites.get(id);
    return i ? { ...i } : null;
  }

  async revokeInvite(
    slug: string,
    id: string,
    now: number,
    actor: Actor,
  ): Promise<"revoked" | "not_found" | "forbidden"> {
    const t = this.find(slug);
    if (!t) return "not_found";
    if (!isOwner(this.memberRecords(t), actor)) return "forbidden";
    const i = this.invites.get(id);
    if (!i || i.team !== slug || i.expiresAt <= now) return "not_found";
    this.invites.delete(id);
    return "revoked";
  }

  async acceptInvite(invite: InviteRecord, actor: Actor, now: number): Promise<"joined" | "member" | "not_found"> {
    const i = this.invites.get(invite.id);
    const t = this.find(invite.team);
    if (!i || i.team !== invite.team || i.expiresAt <= now || !t) return "not_found";
    if (isMemberOf(this.memberRecords(t), actor)) return "member";
    t.members.push(actor.user);
    t.roles = { ...t.roles, [actor.user]: { role: i.role, label: i.label, addedAt: now } };
    this.invites.delete(i.id);
    return "joined";
  }

  async putTeam(
    t: { slug: string; name: string; plan: string; limit: number | null },
    opts: { force?: boolean } = {},
  ): Promise<void> {
    assertTeamFields(t);
    const b = this.billing.get(t.slug) ?? emptyBilling(t.slug);
    if (!opts.force && b.ownerSubscriptionId !== null && isLive(b.ownerStatus)) throw new BillingManagedError(t.slug);
    this.advanceBilling(t, b);
    const old = this.find(t.slug);
    this.teams.set(t.slug, {
      members: [],
      revision: 0,
      monitors: [],
      channels: [],
      ...old,
      ...t,
    });
  }

  /** Every plan write advances the billing version (creating the item), and with no live owner it is the new base. */
  private advanceBilling(t: { slug: string; plan: string; limit: number | null }, b: BillingRecord): void {
    const ownerLive = b.ownerSubscriptionId !== null && isLive(b.ownerStatus);
    this.billing.set(t.slug, {
      ...b,
      ...(ownerLive ? {} : { basePlan: t.plan, baseLimit: t.limit }),
      version: b.version + 1,
    });
  }

  async teamExists(slug: string): Promise<boolean> {
    return this.teams.has(slug) || this.deleted.has(slug);
  }

  async createPersonalTeam(
    t: { slug: string; name: string; plan: string; limit: number | null },
    principal: string,
  ): Promise<"created" | "exists"> {
    assertTeamFields(t);
    if (this.teams.has(t.slug) || this.deleted.has(t.slug)) return "exists";
    this.teams.set(t.slug, { ...t, members: [principal], revision: 0, monitors: [], channels: [] });
    return "created";
  }

  async addMember(slug: string, principal: string): Promise<void> {
    const t = this.find(slug);
    if (!t) throw new Error(`unknown team ${slug}`);
    if (!t.members.includes(principal)) t.members.push(principal);
  }

  async listTeams(principals: string[]): Promise<Team[]> {
    return [...this.teams.values()]
      .filter((t) => t.members.some((m) => principals.includes(m)))
      .sort((a, b) => a.slug.localeCompare(b.slug))
      .map(view);
  }

  async getTeam(slug: string, principals: string[]): Promise<Team | null> {
    const t = this.find(slug);
    return t && t.members.some((m) => principals.includes(m)) ? view(t) : null;
  }

  async addChannel(slug: string, channel: Channel, encryptedSecret: string): Promise<AddChannelOutcome> {
    assertChannelFields(channel, encryptedSecret);
    if (this.deleted.has(slug)) return "gone";
    const t = this.find(slug)!;
    if (t.channels.some((c) => c.name === channel.name)) return "exists";
    if (t.channels.length >= MAX_CHANNELS_PER_TEAM) return "limit";
    t.channels.push({ ...channel, secret: encryptedSecret });
    return "created";
  }

  async deleteChannel(slug: string, name: string): Promise<"deleted" | "not_found" | "in_use"> {
    const t = this.find(slug)!;
    if (!t.channels.some((c) => c.name === name)) return "not_found";
    if (t.monitors.some((m) => m.channels.includes(name))) return "in_use";
    t.channels = t.channels.filter((c) => c.name !== name);
    return "deleted";
  }

  async channelSecret(slug: string, name: string): Promise<string | null> {
    return this.find(slug)?.channels.find((c) => c.name === name)?.secret ?? null;
  }

  /** Test alert sends per "<slug> <window>": the DynamoDB store's counter items. */
  readonly testSends = new Map<string, number>();

  async takeTestSend(slug: string, at: number, max: number): Promise<boolean> {
    const key = `${slug} ${Math.floor(at / TEST_SEND_WINDOW_MS)}`;
    const n = this.testSends.get(key) ?? 0;
    if (n >= max) return false;
    this.testSends.set(key, n + 1);
    return true;
  }

  async teamDeleted(slug: string): Promise<boolean> {
    return this.deleted.has(slug);
  }

  async monitorRoutes(slug: string, monitor: string): Promise<ChannelRoute[] | null> {
    const t = this.find(slug);
    const m = t?.monitors.find((x) => x.name === monitor);
    if (!t || !m) return null;
    return m.channels.flatMap((n) => {
      const c = t.channels.find((x) => x.name === n);
      return c ? [{ name: c.name, type: c.type, secret: c.secret }] : [];
    });
  }

  /** Index entries of shared function declarations, by "<network> <address>" (TeamStore.sharedFunctions). */
  readonly shared = new Map<string, SharedFunctions>();
  /** The index's backfill marker (functionsIndexed). A fresh memory store has no monitors to backfill. */
  indexed = true;

  async functionsIndexed(): Promise<boolean> {
    return this.indexed;
  }

  async applyMonitors(
    slug: string,
    baseRevision: number,
    monitors: Monitor[],
    shared: readonly SharedFunctions[] = [],
  ): Promise<ApplyOutcome> {
    const t = this.find(slug);
    if (monitorSetBytes(monitors) > MAX_MONITOR_SET_BYTES) return { ok: false, reason: "too_large" };
    // A deleted team: DynamoDB keeps a tombstone at a newer revision, so the same apply fails as stale there.
    if (!t) return { ok: false, reason: "stale", current: baseRevision + 1 };
    if (t.revision !== baseRevision) return { ok: false, reason: "stale", current: t.revision };
    if (t.limit !== null && monitors.length > t.limit) {
      return { ok: false, reason: "quota", limit: t.limit, count: monitors.length };
    }
    const names = new Set(t.channels.map((c) => c.name));
    if (monitors.some((m) => m.channels.some((c) => !names.has(c)))) {
      return { ok: false, reason: "missing_channel", team: view(t) };
    }
    if (shared.length && !this.indexed) return { ok: false, reason: "unindexed" };
    if (shared.some((e) => (this.shared.get(`${e.network} ${e.address}`)?.version ?? 0) !== e.version)) {
      return { ok: false, reason: "contended" };
    }
    // Entries are kept, as tombstones when empty, so their versions only increase.
    for (const e of shared) this.shared.set(`${e.network} ${e.address}`, clone({ ...e, version: e.version + 1 }));
    t.monitors = clone(monitors);
    t.revision += 1;
    return { ok: true, team: view(t) };
  }

  async sharedFunctions(keys: readonly AddressKey[]): Promise<SharedFunctions[]> {
    return keys.map((k) =>
      clone(this.shared.get(`${k.network} ${k.address}`) ?? { ...k, version: 0, declarations: {} }),
    );
  }

  /**
   * Updates the index for a team's monitors replaced from `before` to `after` outside apply, as apply would: for
   * tests and the mock's seed route, which arrange monitors directly.
   */
  reindexTeam(slug: string, before: readonly Monitor[], after: readonly Monitor[]): void {
    const entries = changedFunctionAddresses(before, after).map(
      (k) => this.shared.get(`${k.network} ${k.address}`) ?? { ...k, version: 0, declarations: {} },
    );
    for (const e of withTeamFunctions(entries, slug, after)) {
      this.shared.set(`${e.network} ${e.address}`, { ...e, version: e.version + 1 });
    }
  }
}

export class MemoryEngineStatusStore implements EngineStatusStore {
  readonly records = new Map<string, EngineStatusRecord>();

  async get(network: string): Promise<EngineStatusRecord | null> {
    const r = this.records.get(network);
    return r ? clone(r) : null;
  }

  async put(record: EngineStatusRecord): Promise<void> {
    this.records.set(record.network, clone(record));
  }
}

export class MemoryCompileStatusStore implements CompileStatusStore {
  /** network → team → record (null: a cleared marker). */
  readonly records = new Map<string, Map<string, CompileStatus | null>>();
  /** network → team → the version number and team revision that wrote the record, for fenced writes. */
  private readonly gens = new Map<string, Map<string, { gen: number; rev: number }>>();

  async get(team: string, network: string): Promise<CompileStatus | null> {
    const r = this.records.get(network)?.get(team);
    return r ? clone(r) : null;
  }

  async replace(network: string, statuses: ReadonlyMap<string, CompileStatus>, fence?: CompileFence): Promise<void> {
    if (!fence) {
      this.records.set(network, new Map([...statuses].map(([team, s]) => [team, cappedStatus(s)])));
      this.gens.delete(network);
      return;
    }
    const gen = versionNumber(fence.version);
    const records = this.records.get(network) ?? new Map<string, CompileStatus | null>();
    const gens = this.gens.get(network) ?? new Map<string, { gen: number; rev: number }>();
    const mine = new Set([...fence.teams.keys(), ...statuses.keys()]);
    for (const team of mine) {
      const s = statuses.get(team);
      const rev = s?.revision ?? fence.teams.get(team) ?? 0;
      const had = gens.get(team);
      if (!had || had.gen < gen || (had.gen === gen && had.rev <= rev)) {
        records.set(team, s ? cappedStatus(s) : null);
        gens.set(team, { gen, rev });
      }
    }
    for (const team of [...records.keys()]) {
      if (!mine.has(team) && (gens.get(team)?.gen ?? 0) <= gen) {
        records.delete(team);
        gens.delete(team);
      }
    }
    this.records.set(network, records);
    this.gens.set(network, gens);
  }
}

export class MemoryRejectionStore implements RejectionStore {
  /** network → remembered state. */
  readonly records = new Map<string, RejectionState>();

  async get(network: string): Promise<RejectionState> {
    return clone(this.records.get(network) ?? { rejections: [], statusVersion: null, rev: 0 });
  }

  async put(
    network: string,
    state: Pick<RejectionState, "rejections" | "statusVersion" | "statusFormat">,
    expectedRev: number,
  ): Promise<number> {
    const rev = this.records.get(network)?.rev ?? 0;
    if (rev !== expectedRev) throw new RejectionConflict(network);
    this.records.set(
      network,
      clone({
        rejections: [...state.rejections],
        statusVersion: state.statusVersion,
        ...(state.statusFormat === undefined ? {} : { statusFormat: state.statusFormat }),
        rev: rev + 1,
      }),
    );
    return rev + 1;
  }
}

export class MemoryPlanStore implements PlanStore {
  readonly plans = new Map<string, PlanRecord>();
  async put(plan: PlanRecord): Promise<void> {
    this.plans.set(plan.id, { ...plan });
  }
  async get(id: string, now: number): Promise<PlanRecord | null> {
    const p = this.plans.get(id);
    return p && p.expiresAt > now ? { ...p } : null;
  }
}

export class MemoryLinkStore implements LinkStore {
  readonly links = new Map<string, ChannelLink>();
  async put(link: ChannelLink): Promise<void> {
    this.links.set(link.id, structuredClone(link));
  }
  async get(id: string, now: number): Promise<ChannelLink | null> {
    const l = this.links.get(id);
    return l && l.expiresAt > now ? structuredClone(l) : null;
  }
  async bind(id: string, session: string): Promise<void> {
    const l = this.links.get(id);
    if (l && !l.spent) l.session = session;
  }
  async spend(id: string): Promise<void> {
    const l = this.links.get(id);
    if (l) l.spent = true;
  }
}

const DAY = 24 * 3600_000;

export class MemoryAlertStore implements AlertStore {
  readonly alerts = new Map<string, Alert[]>();
  /** Team, then monitor: the date of its latest alert (recordLastAlert). */
  private readonly last = new Map<string, Map<string, string>>();

  private of(team: string): Alert[] {
    let list = this.alerts.get(team);
    if (!list) this.alerts.set(team, (list = []));
    return list;
  }

  /** Idempotent on the item key the DynamoDB store uses (time and id), so a retried write is a no-op. */
  async record(team: string, alert: Alert): Promise<void> {
    const list = this.of(team);
    const at = Date.parse(alert.at);
    if (!list.some((a) => a.id === alert.id && Date.parse(a.at) === at)) list.push({ ...alert });
  }

  async recordLastAlert(team: string, monitor: string, at: string): Promise<void> {
    let dates = this.last.get(team);
    if (!dates) this.last.set(team, (dates = new Map()));
    const stored = dates.get(monitor);
    if (!stored || Date.parse(at) > Date.parse(stored)) dates.set(monitor, new Date(at).toISOString());
  }

  async forgetLastAlerts(team: string, monitors: string[]): Promise<void> {
    for (const m of monitors) this.last.get(team)?.delete(m);
  }

  async list(team: string, opts: { monitor?: string; since?: number; now?: number; limit: number }): Promise<Alert[]> {
    const from = Math.max(opts.since ?? 0, oldestKeptAlert(opts.now ?? Date.now()));
    return this.of(team)
      .filter((a) => (opts.monitor === undefined || a.monitor === opts.monitor) && Date.parse(a.at) >= from)
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
      .slice(0, opts.limit)
      .map((a) => ({ ...a }));
  }

  async deleteAll(team: string): Promise<number> {
    const n = (this.alerts.get(team)?.length ?? 0) + (this.last.get(team)?.size ?? 0);
    this.alerts.delete(team);
    this.last.delete(team);
    return n;
  }

  async summary(team: string, monitors: string[], now: number): Promise<Map<string, AlertSummary>> {
    const out = new Map<string, AlertSummary>();
    for (const name of monitors) {
      const mine = this.of(team).filter((a) => a.monitor === name && Date.parse(a.at) >= oldestKeptAlert(now));
      const latest = mine.reduce<Alert | null>((x, a) => (!x || Date.parse(a.at) > Date.parse(x.at) ? a : x), null);
      out.set(name, {
        lastAlertAt: laterDate(latest?.at, this.last.get(team)?.get(name)),
        alerts24h: mine.filter((a) => Date.parse(a.at) >= now - DAY).length,
      });
    }
    return out;
  }
}

export class MemoryTokenStore implements TokenStore {
  readonly tokens: Map<string, TokenRecord>;
  constructor(private readonly teams: MemoryTeamStore) {
    this.tokens = teams.tokens;
  }

  async issueToken(token: TokenRecord, maxLive: number): Promise<"created" | "limit" | "gone"> {
    if (this.teams.deleted.has(token.team)) return "gone";
    const t = this.teams.teams.get(token.team);
    if (!t) throw new Error(`unknown team ${token.team}`);
    if (this.tokens.has(token.id)) throw new Error(`token ${token.id} exists`);
    if ((await this.listTokens(token.team)).length >= maxLive) return "limit";
    this.tokens.set(token.id, { ...token });
    t.members.push(tokenPrincipal(token.id));
    return "created";
  }

  async getToken(id: string): Promise<TokenRecord | null> {
    const t = this.tokens.get(id);
    return t && !this.teams.deleted.has(t.team) ? { ...t } : null;
  }

  async listTokens(team: string): Promise<TokenRecord[]> {
    return [...this.tokens.values()]
      .filter((t) => t.team === team && t.revokedAt === null)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map((t) => ({ ...t }));
  }

  async revokeToken(team: string, id: string, at: number): Promise<"revoked" | "not_found"> {
    const t = this.tokens.get(id);
    if (!t || t.team !== team || t.revokedAt !== null) return "not_found";
    t.revokedAt = at;
    const m = this.teams.teams.get(team);
    if (m) m.members = m.members.filter((p) => p !== tokenPrincipal(id));
    return "revoked";
  }
}

/**
 * Billing rows in memory. Each method checks its conditions and writes without awaiting in between, so it is as
 * atomic as the DynamoDB transaction it stands for.
 */
export class MemoryBillingStore implements BillingStore {
  readonly attempts = new Map<string, Attempt>();
  readonly cleanups = new Map<string, CleanupRow>();
  cursor: string | null = null;
  constructor(private readonly teams: MemoryTeamStore) {}

  private key = (team: string, id: string) => `${team}/${id}`;

  async get(team: string): Promise<BillingRecord> {
    return clone(this.teams.billing.get(team) ?? emptyBilling(team));
  }

  async syncState(team: string) {
    const t = this.teams.teams.get(team);
    return { billing: await this.get(team), team: t ? { plan: t.plan, limit: t.limit } : null };
  }

  async getAttempt(team: string, id: string): Promise<Attempt | null> {
    const a = this.attempts.get(this.key(team, id));
    return a ? clone(a) : null;
  }

  async setCustomer(team: string, customerId: string): Promise<string> {
    const b = this.teams.billing.get(team);
    if (b?.customerId) return b.customerId;
    const next = { ...(b ?? emptyBilling(team)), customerId };
    next.version += 1;
    this.teams.billing.set(team, next);
    return customerId;
  }

  async reserve(a: NewAttempt, expectedVersion: number): Promise<"reserved" | "conflict" | "blocked" | "gone"> {
    if (!ATTEMPT_ID.test(a.id)) throw new Error(`attempt id ${JSON.stringify(a.id)} is invalid`);
    if (this.teams.deleted.has(a.team)) return "gone";
    const b = this.teams.billing.get(a.team) ?? emptyBilling(a.team);
    if (b.version !== expectedVersion || this.attempts.has(this.key(a.team, a.id))) return "conflict";
    const current = b.currentAttemptId === null ? undefined : this.attempts.get(this.key(a.team, b.currentAttemptId));
    if ((b.ownerSubscriptionId !== null && isLive(b.ownerStatus)) || (current && !isTerminal(current.state)))
      return "blocked";
    this.teams.billing.set(a.team, { ...b, currentAttemptId: a.id, version: b.version + 1 });
    this.attempts.set(this.key(a.team, a.id), {
      ...clone(a),
      state: "reserving",
      sessionId: null,
      url: null,
      expiresAt: null,
      subscriptionId: null,
      updatedAt: a.reservedAt,
      ttl: null,
    });
    return "reserved";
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
    const a = this.attempts.get(this.key(team, id));
    if (!a || a.state !== from) return { ok: false, attempt: a ? clone(a) : null };
    const next = transitioned(a, to, fields, now);
    this.attempts.set(this.key(team, id), next);
    return { ok: true, attempt: clone(next) };
  }

  async commitSync(team: string, { expectedVersion, decision, now }: SyncCommit): Promise<"committed" | "conflict"> {
    const { billing, team: plan, attempt, cleanup, fences } = decision;
    if (billing.team !== team) throw new Error("billing record is for another team");
    if (attempt && !syncMayTransition(attempt.from, attempt.to))
      throw new AttemptTransitionError(attempt.from, attempt.to);
    const b = this.teams.billing.get(team) ?? emptyBilling(team);
    const t = this.teams.teams.get(team);
    const row = attempt ? this.attempts.get(this.key(team, attempt.id)) : undefined;
    if (b.version !== expectedVersion) return "conflict";
    if (plan && !t) return "conflict";
    if (attempt && row?.state !== attempt.from) return "conflict";
    if (cleanup && this.cleanups.has(cleanup.subscriptionId)) return "conflict";
    if (fences.some((f) => this.attempts.get(this.key(team, f.id))?.state !== f.state)) return "conflict";
    this.teams.billing.set(team, { ...clone(billing), version: expectedVersion + 1 });
    if (plan && t) Object.assign(t, plan);
    if (attempt && row)
      this.attempts.set(this.key(team, attempt.id), transitioned(row, attempt.to, attempt.fields, now));
    if (cleanup) this.cleanups.set(cleanup.subscriptionId, clone(cleanup));
    return "committed";
  }

  async clearBillingEmail(team: string): Promise<void> {
    const b = this.teams.billing.get(team);
    if (!b || b.billingEmail === null) return;
    this.teams.billing.set(team, { ...b, billingEmail: null, version: b.version + 1 });
  }

  async completeAction(team: string, action: PendingAction): Promise<void> {
    const b = this.teams.billing.get(team);
    if (!b || !b.pendingActions.some((x) => sameAction(x, action))) return;
    this.teams.billing.set(team, {
      ...b,
      pendingActions: b.pendingActions.filter((x) => !sameAction(x, action)),
      version: b.version + 1,
    });
  }

  async getCleanup(subscriptionId: string): Promise<CleanupRow | null> {
    const c = this.cleanups.get(subscriptionId);
    return c ? clone(c) : null;
  }

  async openCleanups(): Promise<CleanupRow[]> {
    return [...this.cleanups.values()].filter((c) => c.state === "open").map(clone);
  }

  async sweepCursor(): Promise<string | null> {
    return this.cursor;
  }

  async setSweepCursor(subscriptionId: string | null): Promise<void> {
    this.cursor = subscriptionId;
  }

  async updateCleanup(
    subscriptionId: string,
    expected: { state: CleanupState; version: number },
    patch: CleanupPatch,
  ): Promise<"updated" | "conflict"> {
    const from = expected.state;
    if (!cleanupMayMove(from, patch.state ?? from)) throw new Error(`cleanup cannot move ${from} -> ${patch.state}`);
    const c = this.cleanups.get(subscriptionId);
    if (!c || c.state !== from || c.version !== expected.version) return "conflict";
    this.cleanups.set(subscriptionId, { ...c, ...clone(patch), version: c.version + 1 });
    return "updated";
  }
}

export class MemoryFeedbackStore implements FeedbackStore {
  /** Every stored submission, oldest first. */
  readonly submissions: FeedbackRecord[] = [];
  /**
   * The day counters by team and UTC day, as DynamoDB's DAY# and GAPDAY# items: each counts what its own method is
   * passed, so a gap stored through submit (an unclaimed team's) never counts toward submitGap's positions.
   */
  private readonly days = new Map<string, number>();
  private readonly gapDays = new Map<string, number>();
  async submit(record: FeedbackRecord, maxPerDay: number): Promise<"stored" | "limit"> {
    const key = `${record.team}#${feedbackDay(record.createdAt)}`;
    const n = this.days.get(key) ?? 0;
    if (n >= maxPerDay) return "limit";
    this.days.set(key, n + 1);
    this.submissions.push(structuredClone(record));
    return "stored";
  }
  async submitGap(record: FeedbackRecord): Promise<number | { failed: unknown }> {
    this.submissions.push(structuredClone(record));
    const key = `${record.team}#${feedbackDay(record.createdAt)}`;
    const n = (this.gapDays.get(key) ?? 0) + 1;
    this.gapDays.set(key, n);
    return n;
  }
  async deleteSubmissions(team: string, submittedBy: string | null): Promise<number> {
    let n = 0;
    for (let i = this.submissions.length - 1; i >= 0; i--) {
      const s = this.submissions[i];
      if (s.team === team && (submittedBy === null || s.submittedBy === submittedBy)) {
        this.submissions.splice(i, 1);
        n += 1;
      }
    }
    return n;
  }
}

export class MemoryStores implements Stores {
  readonly feedback = new MemoryFeedbackStore();
  readonly teams = new MemoryTeamStore();
  readonly billing = new MemoryBillingStore(this.teams);
  readonly tokens = new MemoryTokenStore(this.teams);
  readonly plans = new MemoryPlanStore();
  readonly links = new MemoryLinkStore();
  readonly alerts = new MemoryAlertStore();
  readonly compileStatus = new MemoryCompileStatusStore();
  readonly engineStatus = new MemoryEngineStatusStore();
}
