import { UNCLAIMED_STOPPED } from "../domain/unclaimed.js";
import type { CompileError, TeamRules } from "./types.js";

/**
 * Teams whose claim window has passed are compiled with no monitors and reported with one team-wide error. A team
 * with no monitors has nothing to stop, so it is left as it is and reports nothing (a swept team's tombstone too).
 */
export function stopUnclaimed(
  teams: readonly TeamRules[],
  now: number,
): { teams: TeamRules[]; errors: CompileError[] } {
  const errors: CompileError[] = [];
  const out = teams.map((t) => {
    if (t.claimBy === undefined || t.claimBy > now) return t;
    if (Array.isArray(t.monitors) && t.monitors.length === 0) return t;
    errors.push({ team: t.slug, monitor: null, index: null, code: "unclaimed_expired", reason: UNCLAIMED_STOPPED });
    return { ...t, monitors: [] };
  });
  return { teams: out, errors };
}
