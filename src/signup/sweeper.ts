// The sweep of unclaimed teams past delete_at, or never used, and its Lambda entry point (infra/signup.tf, module
// "signup_sweeper"). Bundled to dist/signup-sweeper/index.mjs by scripts/build.ts.
//
// A team that expires stops answering and stops compiling on its own (the compiler leaves it out of the snapshot),
// so no compile trigger is sent here. Once an hour this removes up to SWEEP_BATCH of the teams that were due
// SWEEP_GRACE_MS ago: past delete_at, or never applied a monitor (revision 0) UNUSED_MS after sign-up
// (src/domain/unclaimed.ts isDue). Their monitors go first, through the same apply the API runs (so the shared
// function index drops their declarations), then the team as a person's delete leaves it, which frees its slot in
// the total cap. A never-used team that applies or is claimed after it was listed survives: the removal is conditional
// on revision 0 and plan "unclaimed", and that conflict is no failure.
//
// Then what the removed teams still hold goes, as for a team its owner deletes (src/team-deletion.ts): their alert
// history with the dates of their latest alerts, and their tokens. No person can send that delete again, so the
// tombstone is marked, and every sweep takes up all the marked ones, those a failure or the time limit left behind
// too. The mark goes only with a sweep SWEEP_GRACE_MS or more after the tombstone: the router can still be storing an
// alert whose team it looked up before the tombstone, and that sweep deletes it. A team removed before the mark
// existed is not taken up.
//
// A team whose step fails, or whose removal conflicts past delete_at, is logged with its slug, counted in `failed` and
// picked up again by the next sweep; one team's failure never stops the others. When any team failed, the sweep
// rejects once every team has been tried, so the errors alarm reports it. A sweep that runs short of time on a large
// history stops, counts the teams left in `unfinished` and does not reject: the next one goes on from there.
//
// Wiring, from the environment infra/signup.tf sets:
//   LOOKOUT_TEAMS_TABLE    the teams table
//   LOOKOUT_ALERTS_TABLE   the alerts table
import type { Context } from "aws-lambda";
import { isExpired } from "../domain/unclaimed.js";
import { jsonLogger, warn, type Logger } from "../log.js";
import { sharedFunctionWrites } from "../shared-functions.js";
import { documentClient, DynamoAlertStore, DynamoTeamStore, DynamoTokenStore } from "../store/dynamo.js";
import type { AlertStore, TeamStore, TokenStore } from "../store/types.js";
import { finishDeletion } from "../team-deletion.js";

/** Teams removed per sweep; a backlog is worked off over the next hours. */
const SWEEP_BATCH = 25;
/**
 * How long past delete_at a team waits before it is swept. A claim is refused from delete_at on by the clock its
 * request read, so one read just before delete_at can still commit just after it; emptying the monitors of a team
 * listed in that moment would empty a claimed team's. Longer than any API request (29 s) or router run (30 s) lives
 * (infra/lambda.tf).
 */
export const SWEEP_GRACE_MS = 5 * 60_000;
/** The time left at which no more history is started: room to finish the page being deleted, and to log. */
export const STOP_BEFORE_MS = 20_000;

/** Teams removed; teams a step failed for; removed teams whose alerts or tokens the time limit left for the next run. */
export interface SweepResult {
  removed: number;
  failed: number;
  unfinished: number;
}

export interface SignupSweeperDeps {
  teams: TeamStore;
  tokens: TokenStore;
  alerts: AlertStore;
  logger: Logger;
  now?: () => number;
}

export function createSignupSweeper(deps: SignupSweeperDeps) {
  const { teams, logger } = deps;
  const now = deps.now ?? Date.now;

  /** `remainingMs`: the time the run has left; without one it has no limit. */
  return async (remainingMs: () => number = () => Infinity): Promise<SweepResult> => {
    const stop = () => remainingMs() < STOP_BEFORE_MS;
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
        removed++;
      } catch (e) {
        logger.error("signup sweep: failed", { team: slug, kind: (e as Error)?.name ?? "Error" });
        failed++;
      }
    }
    let unfinished = 0;
    const pending = await teams.pendingRemovals();
    for (const [i, { slug, deletedAt }] of pending.entries()) {
      if (stop()) {
        unfinished += pending.length - i;
        break;
      }
      try {
        if (!(await finishDeletion(deps, slug, { at, stop }))) unfinished++;
        else if (deletedAt <= at - SWEEP_GRACE_MS) await teams.removalDone(slug);
      } catch (e) {
        logger.error("signup sweep: alerts or tokens not all deleted", {
          team: slug,
          kind: (e as Error)?.name ?? "Error",
        });
        failed++;
      }
    }
    if (unfinished > 0) warn(logger, "signup sweep: out of time, the next sweep goes on", { unfinished });
    logger.info("signup sweep", { removed, failed, unfinished });
    // Every team has been tried; failing the invocation makes the errors alarm (infra/signup.tf) report it.
    if (failed > 0) throw new Error(`signup sweep: ${failed} team(s) failed, ${removed} removed`);
    return { removed, failed, unfinished };
  };
}

/** The sweep the Lambda runs, wired from `env`. */
export function signupSweeperFromEnv(env: Record<string, string | undefined>) {
  const table = env.LOOKOUT_TEAMS_TABLE;
  if (!table) throw new Error("missing configuration: LOOKOUT_TEAMS_TABLE");
  const alerts = env.LOOKOUT_ALERTS_TABLE;
  if (!alerts) throw new Error("missing configuration: LOOKOUT_ALERTS_TABLE");
  const db = documentClient();
  return createSignupSweeper({
    teams: new DynamoTeamStore(db, table),
    tokens: new DynamoTokenStore(db, table),
    alerts: new DynamoAlertStore(db, alerts),
    logger: jsonLogger,
  });
}

type Sweep = ReturnType<typeof createSignupSweeper>;

/** The Lambda entry point of a sweep: it gets the time the invocation has left. */
export const handlerOf =
  (sweep: () => Sweep) => async (_event?: unknown, context?: Pick<Context, "getRemainingTimeInMillis">) =>
    sweep()(context && (() => context.getRemainingTimeInMillis()));

let sweep: Sweep | undefined;

/** Resolves with the counts when no team failed; rejects when any did, after the others were swept. */
export const handler = handlerOf(() => (sweep ??= signupSweeperFromEnv(process.env)));
