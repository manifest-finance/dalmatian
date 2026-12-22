// Team management: owner and member roles, team creation and one-time invite codes. An invite code is
// lki_<id>_<secret>, generated as team tokens are (domain/tokens.ts): 16 random bytes of id in hex and 32 random
// bytes of secret in base64url. Only the SHA-256 of the secret is stored, and the code is shown once.
import { randomBytes } from "node:crypto";
import { MAX_TEAM_SLUG_LENGTH, TEAM_SLUG } from "./limits.js";

export type Role = "owner" | "member";
export const ROLES: readonly Role[] = ["owner", "member"];

/** Teams a person may have created that still exist. */
export const MAX_CREATED_TEAMS = 10;
/** Invites a team may hold that are neither redeemed, revoked nor expired. */
export const MAX_OPEN_INVITES = 50;
export const INVITE_DAYS = 7;
export const MAX_TEAM_NAME_LENGTH = 64;
export const MAX_INVITE_LABEL_LENGTH = 128;
/** Printable, no leading or trailing space, no control characters (as a token name). */
export const PRINTABLE = /^[!-~](?:[ -~]*[!-~])?$/;
/** Slugs a person's personal team uses (domain/personal.ts); never given to a created team. */
export const PERSONAL_PREFIX = "u-";

export const INVITE_ID = /^[0-9a-f]{32}$/;
const INVITE_FORMAT = /^lki_([0-9a-f]{32})_([A-Za-z0-9_-]{43})$/;

/** A principal on the team's member list, with its role. Team tokens are not members in this sense. */
export interface MemberRecord {
  /** user:<id> or org:<id>. */
  principal: string;
  /** Stored role; null for a member added before team management, read as owner. */
  role: Role | null;
  label: string | null;
  /** Epoch milliseconds; null for a member added before team management. */
  addedAt: number | null;
}

export interface InviteRecord {
  id: string;
  team: string;
  role: Role;
  label: string | null;
  /** SHA-256 of the secret, hex. */
  secretHash: string;
  /** The user id of the owner who created it. */
  createdBy: string;
  /** Epoch milliseconds. */
  createdAt: number;
  expiresAt: number;
}

export const isOrgPrincipal = (p: string) => p.startsWith("org:");
export const isUserPrincipal = (p: string) => p.startsWith("user:");
/** The role a member holds: a stored one, or owner for a member added before roles existed. */
export const roleOf = (m: MemberRecord): Role => m.role ?? "owner";

/**
 * The caller's role in a team, from the members their principals match. Owner wins over member when a person
 * matches more than once (as a user and through an organization). A team token is always a member.
 */
export function callerRole(members: readonly MemberRecord[], principals: readonly string[], token: boolean): Role {
  if (token) return "member";
  const mine = members.filter((m) => principals.includes(m.principal));
  return mine.some((m) => roleOf(m) === "owner") ? "owner" : "member";
}

/**
 * A person acting on a team. Owner-only writes and removals re-check the actor inside the store's write, against the
 * same membership snapshot the write is fenced on, so an authorization cannot outlive a demotion.
 */
export interface Actor {
  /** The person's own user:<id> principal: the only one they may remove without being an owner. */
  user: string;
  /** Every principal the session verified: the user and any organization it was issued for. */
  principals: readonly string[];
}

export const isOwner = (members: readonly MemberRecord[], actor: Actor) =>
  callerRole(members, actor.principals, false) === "owner";

/** Anyone may remove their own user membership; removing any other principal, an organization included, takes an owner. */
export const mayRemove = (members: readonly MemberRecord[], actor: Actor, principal: string) =>
  principal === actor.user || isOwner(members, actor);

/** Whether the actor already belongs to the team through any verified principal, an organization included. */
export const isMemberOf = (members: readonly MemberRecord[], actor: Actor) =>
  members.some((m) => actor.principals.includes(m.principal));

/** Owners who are people: an organization's role never counts toward keeping a team owned. */
export const personOwners = (members: readonly MemberRecord[]) =>
  members.filter((m) => isUserPrincipal(m.principal) && roleOf(m) === "owner").length;

/** Whether `principal` is the only person who owns the team, so it may not leave or be demoted. */
export const isLastOwner = (members: readonly MemberRecord[], principal: string) => {
  const m = members.find((x) => x.principal === principal);
  return !!m && isUserPrincipal(principal) && roleOf(m) === "owner" && personOwners(members) === 1;
};

/** The slug a name gives when none is passed: lowercase letters and digits joined by single hyphens. */
export function slugFromName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_TEAM_SLUG_LENGTH)
    .replace(/-+$/, "");
}

export const validSlug = (s: string) => s.length <= MAX_TEAM_SLUG_LENGTH && TEAM_SLUG.test(s);

export function newInvite(): { id: string; secret: string; code: string } {
  const id = randomBytes(16).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  return { id, secret, code: `lki_${id}_${secret}` };
}

export function parseInvite(code: string): { id: string; secret: string } | null {
  const m = INVITE_FORMAT.exec(code);
  return m ? { id: m[1], secret: m[2] } : null;
}

export const memberView = (m: MemberRecord) => ({
  principal: m.principal,
  kind: isOrgPrincipal(m.principal) ? ("org" as const) : ("user" as const),
  role: roleOf(m),
  label: m.label,
  added_at: m.addedAt === null ? null : new Date(m.addedAt).toISOString(),
});

/** The API's view of an invite: never the secret or its hash. */
export const inviteView = (i: InviteRecord) => ({
  id: i.id,
  role: i.role,
  label: i.label,
  created_by: i.createdBy,
  created_at: new Date(i.createdAt).toISOString(),
  expires_at: new Date(i.expiresAt).toISOString(),
});
