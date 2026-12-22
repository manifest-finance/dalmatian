import {
  changedFunctionAddresses,
  crossTeamFunctionErrors,
  othersInIndex,
  sharedEntryBytes,
  teamShareBytes,
  withTeamFunctions,
  type SharedFunctions,
} from "./compiler/index.js";
import type { Monitor, Team } from "./domain/types.js";
import { ApiError } from "./errors.js";
import {
  MAX_SHARED_ENTRY_BYTES,
  MAX_SHARED_FUNCTION_ENTRIES_PER_APPLY,
  MAX_SHARED_TRANSACTION_BYTES,
  MAX_TEAM_SHARE_BYTES,
  type TeamStore,
} from "./store/types.js";

/**
 * Function declarations are shared with every other team on the same address (compiler/declarations.ts).
 * A set that introduces one is refused when it conflicts with another team's stored declaration, takes an
 * address past the function budget or gives the team more than its share of it; what the team already has
 * stored is never refused, so the monitors stored first keep their declarations. Other teams' declarations come
 * from the index entries of the addresses whose declarations the set changes, read by key. Returns those entries
 * with the team's declarations replaced, for apply to write in the same transaction as the monitors.
 */
export async function sharedFunctionWrites(teams: TeamStore, t: Team, next: Monitor[]): Promise<SharedFunctions[]> {
  const changed = changedFunctionAddresses(t.monitors, next);
  if (!changed.length) return [];
  if (changed.length > MAX_SHARED_FUNCTION_ENTRIES_PER_APPLY) {
    throw new ApiError(
      "validation_failed",
      `the set changes function declarations on ${changed.length} addresses; one apply may change them on at most ${MAX_SHARED_FUNCTION_ENTRIES_PER_APPLY}, so apply the change in steps`,
    );
  }
  // Until the index is built from the monitors stored before it, it cannot answer for them (apply refuses too).
  if (!(await teams.functionsIndexed())) throw unindexed();
  const entries = await teams.sharedFunctions(changed);
  const errors = crossTeamFunctionErrors(next, t.monitors, othersInIndex(entries, t.slug)).map((e) => ({
    monitor: e.monitor,
    field: "functions",
    message: e.message,
  }));
  if (errors.length) throw new ApiError("validation_failed", `${errors.length} validation error(s)`, { errors });
  const updated = withTeamFunctions(entries, t.slug, next);
  // An entry may only grow while it fits its bound, which keeps the apply's transaction inside DynamoDB's limits.
  const full = updated.find(
    (e, i) => sharedEntryBytes(e) > MAX_SHARED_ENTRY_BYTES && sharedEntryBytes(e) > sharedEntryBytes(entries[i]),
  );
  if (full) {
    throw new ApiError(
      "validation_failed",
      `the function declarations on ${full.address} (${full.network}), across every team's monitors, would take more than the ${MAX_SHARED_ENTRY_BYTES} bytes one address can hold; declare fewer or shorter functions there`,
    );
  }
  // One team's declarations may take at most a quarter of an entry, however long its parameter names.
  const greedy = updated.find(
    (e, i) =>
      teamShareBytes(e, t.slug) > MAX_TEAM_SHARE_BYTES &&
      teamShareBytes(e, t.slug) > teamShareBytes(entries[i], t.slug),
  );
  if (greedy) {
    throw new ApiError(
      "validation_failed",
      `the function declarations this team holds on ${greedy.address} (${greedy.network}) would take more than ${MAX_TEAM_SHARE_BYTES} bytes, a quarter of what one address holds; declare fewer functions there or use shorter parameter names`,
    );
  }
  // The entries are written in one transaction, so their actual sizes together must fit it.
  const bytes = updated.reduce((n, e) => n + sharedEntryBytes(e), 0);
  if (bytes > MAX_SHARED_TRANSACTION_BYTES) {
    throw new ApiError(
      "validation_failed",
      `the function declarations this set changes take ${bytes} bytes in the index across ${updated.length} addresses; one apply may write at most ${MAX_SHARED_TRANSACTION_BYTES}, so apply the change in steps`,
    );
  }
  return updated;
}

// A documented refusal rather than an internal error: plan's contract has no 500, and nothing was written.
export const unindexed = () =>
  new ApiError(
    "validation_failed",
    "function declarations cannot change until the index of shared function declarations is built (an operator runs npm run index-functions); sets that leave them unchanged are unaffected",
  );
