// A personal team is an ordinary team for a person who belongs to no team. Its slug is a
// hash of the user id, so ids that differ only in case or punctuation never share a team.
import { createHash } from "node:crypto";
import { PERSONAL_PLAN } from "./plans.js";
import type { Team } from "./types.js";

export const personalSlug = (userId: string): string =>
  "u-" + createHash("sha256").update(userId, "utf8").digest("hex").slice(0, 32);

/** The personal team before anything is stored for it. */
export const personalTeam = (userId: string): Team => ({
  slug: personalSlug(userId),
  name: "Personal",
  plan: PERSONAL_PLAN.id,
  limit: PERSONAL_PLAN.limit,
  revision: 0,
  monitors: [],
  channels: [],
});
