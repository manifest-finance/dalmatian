// An unclaimed team: opened by a coding agent without a login, claimed later by a person. The values here are
// fixed by the sign-up design; every other module reads them from this file.
import { createHash, randomBytes } from "node:crypto";
import { UNCLAIMED_PLAN } from "./plans.js";
import type { Team } from "./types.js";

export const UNCLAIMED_PREFIX = "a-";
/** The slug newUnclaimedTeam makes, which POST /v1/teams refuses; other slugs starting a- stay open to people. */
export const UNCLAIMED_SLUG = /^a-[0-9a-f]{32}$/;
export const CLAIM_MS = 14 * 86_400_000;
export const DELETE_MS = 30 * 86_400_000;
/** Sign-ups one source address may make in one window, unless LOOKOUT_SIGNUPS_PER_ADDRESS says otherwise. */
export const DEFAULT_SIGNUPS_PER_ADDRESS = 3;
export const UNCLAIMED_NAME = "Unclaimed";
export const UNCLAIMED_STOPPED = "the account was not claimed within 14 days; run dalmatian claim to resume";
export const UNCLAIMED_NO_FUNCTIONS =
  "an unclaimed account cannot watch function calls; claim the account first: dalmatian claim";
export const UNCLAIMED_CHANNEL_TYPES =
  "an unclaimed account can add only Discord and Slack channels; claim the account first: dalmatian claim";

/** What the claim's answer tells the agent that sent it: the account's token is cancelled, and what to use instead. */
export const claimedNext = (slug: string) =>
  "The token from sign-up is cancelled: a request with it now answers 401, so delete your copy. " +
  "Go on with the sign-in of the person who claimed the account. For an agent or a CI job that runs without them, " +
  `the owner issues a new token: POST /v1/teams/${slug}/tokens.`;

const HOUR_MS = 3_600_000;
/** The per-address window, unless LOOKOUT_SIGNUP_WINDOW_SECONDS says otherwise: one UTC day. */
export const DEFAULT_SIGNUP_WINDOW_MS = 24 * HOUR_MS;

export function newUnclaimedTeam(at: number) {
  return {
    slug: UNCLAIMED_PREFIX + randomBytes(16).toString("hex"),
    name: UNCLAIMED_NAME,
    plan: UNCLAIMED_PLAN.id,
    limit: UNCLAIMED_PLAN.limit as number,
    claimBy: at + CLAIM_MS,
    deleteAt: at + DELETE_MS,
  };
}

/**
 * The fixed window `at` falls in, counted from the epoch, so a window of 86400 seconds is the UTC day:
 * sha256(ip) first 32 hex + "#" + the window in seconds + "s#" + floor(at / windowMs). The length is in the key so that
 * a change of window never reads a counter written under another. The item may expire one window after its window ends.
 */
export function signupWindow(
  ip: string,
  at: number,
  windowMs: number = DEFAULT_SIGNUP_WINDOW_MS,
): { key: string; expiresAt: number } {
  const n = Math.floor(at / windowMs);
  return {
    key: `${createHash("sha256").update(ip).digest("hex").slice(0, 32)}#${windowMs / 1000}s#${n}`,
    expiresAt: Math.ceil(((n + 2) * windowMs) / 1000),
  };
}

export const isUnclaimed = (t: Pick<Team, "plan">) => t.plan === UNCLAIMED_PLAN.id;
export const isExpired = (t: Pick<Team, "plan" | "deleteAt">, now: number) =>
  isUnclaimed(t) && t.deleteAt !== undefined && t.deleteAt <= now;
/**
 * An unclaimed team that never applied a monitor (revision 0) is removed this long after it was created, so its place
 * in the total cap does not stay taken for 30 days. Created is delete_at - DELETE_MS: no other attribute records it.
 */
export const UNUSED_MS = 24 * HOUR_MS;
/** Due for removal by the sweep at `now`: past delete_at, or at revision 0 UNUSED_MS after it was created. */
export const isDue = (t: Pick<Team, "plan" | "deleteAt" | "revision">, now: number) =>
  isExpired(t, now) ||
  (isUnclaimed(t) && t.revision === 0 && t.deleteAt !== undefined && t.deleteAt - DELETE_MS + UNUSED_MS <= now);
