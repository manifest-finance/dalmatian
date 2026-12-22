// The sweep of unclaimed teams past delete_at, or never used, and its Lambda entry point (infra/signup.tf, module
// "signup_sweeper"). Bundled to dist/signup-sweeper/index.mjs by scripts/build.ts.
//
// A team that expires stops answering and stops compiling on its own (the compiler leaves it out of the snapshot),
// so no compile trigger is sent here. Once an hour this removes up to SWEEP_BATCH of the teams that were due
// SWEEP_GRACE_MS ago: past delete_at, or never applied a monitor (revision 0) UNUSED_MS after sign-up
// (src/domain/unclaimed.ts isDue). Their monitors go first, through the same apply the API runs (so the shared
// function index drops their declarations), then the team as a person's delete leaves it, which frees its slot in
// the total cap, then its tokens. A never-used team that applies or is claimed after it was listed survives: the
// removal is conditional on revision 0 and plan "unclaimed", and that conflict is no failure. A team whose step fails,
// or whose removal conflicts past delete_at, is logged with its slug, counted in `failed` and picked up again by the
// next sweep; one team's failure never stops the others. When any team failed, the sweep rejects once every team has been tried, so the errors alarm
// reports it; a sweep with no failure resolves with the counts. A team counts as removed only after its tokens are
// revoked. A failed token revocation after the team is gone counts it in `failed` and is not retried (the team is no
// longer listed), which is harmless: a token of a tombstoned team does not authenticate.
//
// Wiring, from the environment infra/signup.tf sets:
//   LOOKOUT_TEAMS_TABLE   the teams table
import { isExpired } from "../domain/unclaimed.js";
import { jsonLogger, type Logger } from "../log.js";
import { sharedFunctionWrites } from "../shared-functions.js";
import { documentClient, DynamoTeamStore, DynamoTokenStore } from "../store/dynamo.js";
import type { TeamStore, TokenStore } from "../store/types.js";

/** Teams removed per sweep; a backlog is worked off over the next hours. */
const SWEEP_BATCH = 25;
/**
 * How long past delete_at a team waits before it is swept. A claim is refused from delete_at on by the clock its
 * request read, so one read just before delete_at can still commit just after it; emptying the monitors of a team
 * listed in that moment would empty a claimed team's. Longer than any API request lives (29 s, infra/lambda.tf).
 */
export const SWEEP_GRACE_MS = 5 * 60_000;

export interface SignupSweeperDeps {
  teams: TeamStore;
  tokens: TokenStore;
  logger: Logger;
  now?: () => number;
}

export function createSignupSweeper(deps: SignupSweeperDeps) {
  const { teams, tokens, logger } = deps;
  const now = deps.now ?? Date.now;

  return async (): Promise<{ removed: number; failed: number }> => {
    const at = now();
    let removed = 0;
    let failed = 0;
    for (const team of await teams.dueUnclaimed(at - SWEEP_GRACE_MS, SWEEP_BATCH)) {
      const slug = team.slug;
      try {
        let revision = team.revision;
        if (team.monitors.length) {
          const applied = await teams.applyMonitors(slug, revision, [], await sharedFunctionWrites(teams, team, []));
          if (!applied.ok) {
            logger.error("signup sweep: monitors not removed", { team: slug, reason: applied.reason });
            failed++;
            continue;
          }
          revision = applied.team.revision;
        }
        const outcome = await teams.removeUnclaimedTeam(slug, revision, at);
        // Listed for never applying, it applied or was claimed since: it stays, as intended.
        if (outcome === "conflict" && !isExpired(team, at - SWEEP_GRACE_MS)) {
          logger.info("signup sweep: team kept, it changed after it was listed", { team: slug });
          continue;
        }
        if (outcome !== "removed") {
          logger.error("signup sweep: team not removed", { team: slug, outcome });
          failed++;
          continue;
        }
        // As the delete route does: the tombstone already stops the tokens authenticating.
        await Promise.all((await tokens.listTokens(slug)).map((token) => tokens.revokeToken(slug, token.id, at)));
        removed++;
      } catch (e) {
        logger.error("signup sweep: failed", { team: slug, kind: (e as Error)?.name ?? "Error" });
        failed++;
      }
    }
    logger.info("signup sweep", { removed, failed });
    // Every team has been tried; failing the invocation makes the errors alarm (infra/signup.tf) report it.
    if (failed > 0) throw new Error(`signup sweep: ${failed} team(s) failed, ${removed} removed`);
    return { removed, failed };
  };
}

/** The sweep the Lambda runs, wired from `env`. */
export function signupSweeperFromEnv(env: Record<string, string | undefined>) {
  const table = env.LOOKOUT_TEAMS_TABLE;
  if (!table) throw new Error("missing configuration: LOOKOUT_TEAMS_TABLE");
  const db = documentClient();
  return createSignupSweeper({
    teams: new DynamoTeamStore(db, table),
    tokens: new DynamoTokenStore(db, table),
    logger: jsonLogger,
  });
}

let sweep: ReturnType<typeof createSignupSweeper> | undefined;

/** Resolves with the counts when no team failed; rejects when any did, after the others were swept. */
export async function handler(): Promise<{ removed: number; failed: number }> {
  sweep ??= signupSweeperFromEnv(process.env);
  return sweep();
}
