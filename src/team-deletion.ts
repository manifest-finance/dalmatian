// What is left to delete once a tombstone hides a team, shared by the delete routes (src/app.ts) and the sweep of
// unclaimed teams (src/signup/sweeper.ts).
import type { AlertStore, TeamStore, TokenStore } from "./store/types.js";

/**
 * Deletes a deleted team's alert history with the dates of its latest alerts, revokes its tokens, then removes its
 * invites and members, `last` after every other. Only for a team that has its tombstone: from then on the router
 * records no alert for it, and no team that lives on can lose its history here.
 *
 * Every step is safe to repeat, so a failure anywhere is finished by calling it again. `stop` ends it early on a large
 * history, once what was read has been deleted: false means there is more to do.
 */
export async function finishDeletion(
  stores: { alerts: AlertStore; teams: TeamStore; tokens: TokenStore },
  slug: string,
  opts: { at: number; last?: string; stop?: () => boolean },
): Promise<boolean> {
  await stores.alerts.deleteAll(slug, opts.stop);
  if (opts.stop?.()) return false;
  for (const token of await stores.tokens.listTokens(slug)) await stores.tokens.revokeToken(slug, token.id, opts.at);
  await stores.teams.clearDeletedTeam(slug, opts.last);
  return true;
}
