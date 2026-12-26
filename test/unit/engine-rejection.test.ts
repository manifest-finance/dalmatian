// The engine refuses a whole snapshot when one team's monitor compares a uint160 (which the compiler accepts and the
// engine does not), so no team's change goes live. This drives
// the compiler Lambda and GET status together over the same stores: one bad monitor and good ones across three teams.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SQSEvent } from "aws-lambda";
import {
  compile,
  LOCK_FILE,
  publishSnapshot,
  readCurrentVersion,
  readPublishedMonitors,
} from "../../src/compiler/index.js";
import {
  createCompilerHandler,
  MAX_SCHEDULE_AGE_MS,
  toTeamRules,
  type CheckResult,
} from "../../src/compiler/lambda.js";
import { ATTRIBUTION_FAILED, RejectionConflict } from "../../src/compiler/rejections.js";
import { assertMatchesContract } from "../../src/contract/openapi.js";
import { parseEngineStatus } from "../../src/engine/status-file.js";
import type { Logger } from "../../src/log.js";
import { MemoryRejectionStore } from "../../src/store/memory.js";
import { userPrincipal } from "../../src/auth/verifier.js";
import { startTestServer, USERS, type TestServer } from "../support/server.js";

const NET = "ethereum_mainnet";
const POOL = "0x000000000004444c5dc75cb358380d2e3de08a90";
const SWAP =
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)";
const BAD_EXPRESSION = "sqrtPriceX96 < 79228162514264337593543950336 OR sqrtPriceX96 > 158456325028528675187087900672";
const M = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  network: NET,
  address: "0x0000000000000000000000000000000000000001",
  events: ["event Upgraded(address indexed implementation)"],
  expression: null,
  severity: "HIGH",
  channels: [],
  enabled: true,
  ...extra,
});
const BAD = M("USDC/USDT pool price outside band", {
  address: POOL,
  events: [SWAP],
  expression: BAD_EXPRESSION,
});
// What the engine writes for it, followed by a second error whose text, like every
// error after the first, any team could have forged.
const engineError = (version: string) =>
  `monitor 'acme: ${BAD.name}' has an invalid expression '${BAD_EXPRESSION}': 'sqrtPriceX96' is uint160: Type mismatch: ` +
  `Unsupported EVM parameter kind for comparison: uint160 (in the ABI this monitor declares for ${POOL}); ` +
  `monitor 'globex: Treasury' has an invalid expression 'x' (${version})`;

/** A point where a run waits until the test lets it go on: `arrived` resolves once the run is there. */
function gate() {
  let reach!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((r) => (reach = r));
  const released = new Promise<void>((r) => (release = r));
  return {
    arrived,
    open: () => release(),
    wait: () => {
      reach();
      return released;
    },
  };
}
type Gate = ReturnType<typeof gate>;

describe("engine rejection feedback, end to end", () => {
  let clock = Date.parse("2026-12-07T19:00:00Z");
  let mock: TestServer;
  let dir: string;
  let lines: { level: string; msg: string; fields?: Record<string, unknown> }[];
  let rejections: MemoryRejectionStore;
  let compiler: ReturnType<typeof createCompilerHandler>;
  let failStatuses = false;
  let raceWrite = false;
  // One-shot pauses, taken by the next run that reaches them.
  let afterScan: Gate | null = null;
  let beforeStatuses: Gate | null = null;

  beforeEach(async () => {
    clock = Date.parse("2026-12-07T19:00:00Z");
    failStatuses = false;
    raceWrite = false;
    afterScan = null;
    beforeStatuses = null;
    mock = await startTestServer({ now: () => clock });
    await mock.stores.teams.putTeam({ slug: "initech", name: "Initech", plan: "starter", limit: 10 });
    // One user reads every team's status, so the test can show what each team sees.
    for (const team of ["globex", "initech"]) await mock.stores.teams.addMember(team, userPrincipal(USERS.dev.id));
    dir = join(mkdtempSync(join(tmpdir(), "lookout-engine-rejection-")), NET);
    lines = [];
    const logger: Logger = {
      info: (msg, fields) => lines.push({ level: "info", msg, fields }),
      error: (msg, fields) => lines.push({ level: "error", msg, fields }),
    };
    rejections = new MemoryRejectionStore();
    compiler = createCompilerHandler({
      source: {
        teamRules: async () => {
          const rows = [...mock.stores.teams.teams.values()].map((t) =>
            toTeamRules({ slug: t.slug, revision: t.revision, monitors: JSON.stringify(t.monitors) }),
          );
          const pause = afterScan;
          afterScan = null;
          if (pause) await pause.wait();
          return rows;
        },
      },
      snapshotDir: dir,
      network: NET,
      statuses: {
        get: (team, network) => mock.stores.compileStatus.get(team, network),
        replace: async (network, statuses, fence) => {
          if (failStatuses) throw new Error("throttled");
          const pause = beforeStatuses;
          beforeStatuses = null;
          if (pause) await pause.wait();
          await mock.stores.compileStatus.replace(network, statuses, fence);
        },
      },
      engineStatus: mock.stores.engineStatus,
      rejections: {
        get: (network) => rejections.get(network),
        put: async (network, state, rev) => {
          // Another run writes first, between this run's read and its write.
          if (raceWrite) {
            raceWrite = false;
            const theirs = await rejections.get(network);
            await rejections.put(network, theirs, theirs.rev);
          }
          return rejections.put(network, state, rev);
        },
      },
      now: () => clock,
      logger,
    });
  });
  afterEach(async () => {
    await mock.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
  });

  const apply = async (team: string) => {
    const t = mock.team(team);
    const body = JSON.stringify({ schema: "lookout.apply.v1", team, revision: t.revision, network: NET });
    const out = await compiler({ Records: [{ messageId: `m-${clock}`, body }] } as unknown as SQSEvent);
    assert.deepEqual(out.batchItemFailures, []);
  };
  const tick = async () => (await compiler({ source: "aws.events", "detail-type": "Scheduled Event" })) as CheckResult;
  /** The engine's status, as the relay copies it, written 10 s ago. */
  const relay = async (
    active: string,
    failing: { version: string; error: string } | null,
    monitors: string[] = [],
    engineVersion = "1.7.0",
  ) => {
    const at = new Date(clock - 10_000).toISOString().replace(/\.\d+Z$/, "Z");
    const file = {
      schema: 1,
      written_at: at,
      started_at: "2026-12-03T21:18:41Z",
      engine_version: engineVersion,
      rules: {
        active: { version: active, activated_at: "2026-12-04T09:57:16Z" },
        failing: failing && {
          ...failing,
          attempts: 15,
          first_failed_at: "2026-12-07T18:58:00Z",
          last_failed_at: at,
          next_retry_at: at,
        },
      },
      networks: { [NET]: { state: "watching", last_block: 1, last_block_at: at } },
      monitors: monitors.map((name) => ({ name, networks: [NET], state: "active", last_match_at: null })),
    };
    await mock.stores.engineStatus.put({
      network: NET,
      relayedAt: clock,
      status: parseEngineStatus(JSON.stringify(file)),
    });
  };
  const status = async (team: string) => {
    const res = await fetch(`${mock.url}/v1/teams/${team}/status`, { headers: { authorization: "Bearer test-token" } });
    const text = await res.text();
    const body = JSON.parse(text);
    assertMatchesContract("GET", "/v1/teams/{team}/status", res.status, body);
    return { body, text, byName: Object.fromEntries(body.monitors.map((m: any) => [m.name, m])) };
  };
  const engineNames = (version: string) =>
    Object.values(readPublishedMonitors(dir, version))
      .map((f) => JSON.parse(f).name as string)
      .sort();
  const GOOD = ["acme: Good", "globex: Treasury", "globex: Vault", "initech: Bridge"];

  async function seedTheLiveMode() {
    mock.seedMonitors("acme", [BAD, M("Good")]);
    mock.seedMonitors("globex", [M("Treasury"), M("Vault")]);
    mock.seedMonitors("initech", [M("Bridge")]);
    await apply("acme");
    assert.equal(readCurrentVersion(dir), "v1");
    assert.deepEqual(
      engineNames("v1"),
      [`acme: ${BAD.name}`, ...GOOD].sort(),
      "the compiler accepts the uint160 comparison",
    );
    // The engine refuses v1 and keeps running what it had.
    await relay("boot", { version: "v1", error: engineError("v1") });
  }

  it("leaves out only the rejected monitor, so the next version activates for every other team", async () => {
    await seedTheLiveMode();
    assert.deepEqual(await tick(), { published: true, version: "v2" });
    assert.deepEqual(
      engineNames("v2"),
      GOOD,
      "only acme's bad monitor is left out; globex's forged mention changes nothing",
    );
    assert.deepEqual(
      (await rejections.get(NET)).rejections.map((r) => [r.team, r.monitor, r.rulesVersion, r.engineVersion]),
      [["acme", BAD.name, "v1", "1.7.0"]],
    );

    // The engine activates v2. The bad monitor's team is told why; nobody else hears of it.
    await relay("v2", null, GOOD);
    const acme = await status("acme");
    assert.equal(acme.byName.Good.state, "active");
    assert.equal(acme.byName[BAD.name].state, "not_running");
    assert.equal(
      acme.byName[BAD.name].reason,
      "the engine rejected this monitor: its expression is invalid: 'sqrtPriceX96' is uint160: Type mismatch: " +
        `Unsupported EVM parameter kind for comparison: uint160 (in the ABI this monitor declares for ${POOL}) ` +
        "(rules version v1, failing since 2026-12-07T18:58:00Z); it stays out of the engine's rules until the monitor is changed",
    );
    assert.doesNotMatch(acme.text, /globex|Treasury/, "the forged second error never reaches acme");
    for (const team of ["globex", "initech"]) {
      const other = await status(team);
      assert.ok(
        other.body.monitors.every((m: any) => m.state === "active"),
        `${team}'s monitors run`,
      );
      assert.doesNotMatch(other.text, /uint160|sqrtPriceX96|USDC|acme/, `${team} sees nothing of acme's monitor`);
    }
  });

  it("does not republish without new evidence, and keeps the monitor out of later versions", async () => {
    await seedTheLiveMode();
    await tick();
    // The relay has not caught up: the status still says v1 fails, but CURRENT is v2 now. Stale evidence.
    assert.deepEqual(await tick(), { published: false, why: "not_current" });
    await relay("v2", null, GOOD);
    assert.deepEqual(await tick(), { published: false, why: "not_failing" });
    clock += 600_000;
    assert.deepEqual(await tick(), { published: false, why: "stale" });
    // Another team's apply compiles everything again: the remembered rejection still holds.
    mock.seedMonitors("globex", [M("Treasury"), M("Vault"), M("Reserve")]);
    await apply("globex");
    assert.equal(readCurrentVersion(dir), "v3");
    assert.deepEqual(engineNames("v3"), [...GOOD, "globex: Reserve"].sort());
    assert.equal((await status("acme")).byName[BAD.name].state, "not_running");
  });

  it("tries the monitor again once its team changes it", async () => {
    await seedTheLiveMode();
    await tick();
    await relay("v2", null, GOOD);
    const fixed = { ...BAD, expression: "amount0 > 0" };
    mock.seedMonitors("acme", [fixed, M("Good")]);
    await apply("acme");
    assert.equal(readCurrentVersion(dir), "v3");
    assert.ok(engineNames("v3").includes(`acme: ${BAD.name}`), "the changed monitor goes back to the engine");
    assert.deepEqual((await rejections.get(NET)).rejections, []);
    const dropped = lines.filter((l) => l.msg === "engine rejections updated").at(-1);
    assert.deepEqual((dropped?.fields?.dropped as unknown[])?.[0], {
      team: "acme",
      monitor: BAD.name,
      why: "monitor_changed",
    });
    await relay("v3", null, [...GOOD, `acme: ${BAD.name}`]);
    assert.equal((await status("acme")).byName[BAD.name].state, "active");
  });

  it("leaves everything as it is and raises the alarm when the error names no monitor", async () => {
    await seedTheLiveMode();
    await relay("boot", { version: "v1", error: "monitors: failed to read monitors/acme_x.json: SECRET-detail" });
    assert.deepEqual(await tick(), { published: false, why: "nothing attributable" });
    assert.equal(readCurrentVersion(dir), "v1");
    const alarm = lines.find((l) => l.msg === ATTRIBUTION_FAILED);
    assert.equal(alarm?.level, "error");
    assert.doesNotMatch(JSON.stringify(lines), /SECRET-detail|acme_x/, "no error text reaches the log");
  });

  describe("recovery from partial failures and races", () => {
    it("publishes again on the next check when the publish failed after the rejection was remembered", async () => {
      await seedTheLiveMode();
      // Another publisher holds the lock: the publish throws, after the rejection is stored.
      writeFileSync(join(dir, LOCK_FILE), "someone else\n");
      await assert.rejects(tick(), /lock/i);
      assert.equal(readCurrentVersion(dir), "v1");
      assert.equal((await rejections.get(NET)).rejections.length, 1);
      rmSync(join(dir, LOCK_FILE));
      // No new evidence (CURRENT is still v1 and still refused), but CURRENT runs a monitor that is remembered out.
      assert.deepEqual(await tick(), { published: true, version: "v2" });
      assert.deepEqual(engineNames("v2"), GOOD);
    });

    it("writes the compile statuses on the next check when they could not be written after a publish", async () => {
      await seedTheLiveMode();
      failStatuses = true;
      await assert.rejects(tick(), /throttled/);
      assert.equal(readCurrentVersion(dir), "v2", "the publish itself went through");
      await relay("v2", null, GOOD);
      // Status cannot say why the monitor is missing yet: the compile record was not written.
      assert.notEqual((await status("acme")).byName[BAD.name].state, "not_running");
      failStatuses = false;
      assert.deepEqual(await tick(), { published: false, why: "statuses repaired" });
      assert.equal(readCurrentVersion(dir), "v2", "repairing statuses publishes nothing");
      assert.equal((await status("acme")).byName[BAD.name].state, "not_running");
      assert.match((await status("acme")).byName[BAD.name].reason, /uint160/);
      assert.deepEqual(await tick(), { published: false, why: "not_failing" }, "and then stays idle");
    });

    it("rewrites statuses recorded in the old format, even when CURRENT's statuses were confirmed", async () => {
      await seedTheLiveMode();
      await tick();
      await relay("v2", null, GOOD);
      // As a compiler from before compiled_at left them: CURRENT confirmed, no status format, records without a time.
      const state = await rejections.get(NET);
      await rejections.put(NET, { rejections: state.rejections, statusVersion: "v2" }, state.rev);
      const teams = ["acme", "globex", "initech"];
      const old = new Map();
      for (const team of teams) {
        const record = { ...(await mock.stores.compileStatus.get(team, NET))! };
        assert.ok(record.compiledAt, `${team} has a record with a time`);
        delete record.compiledAt;
        old.set(team, record);
      }
      await mock.stores.compileStatus.replace(NET, old);
      clock += 30_000;
      assert.deepEqual(await tick(), { published: false, why: "statuses repaired" });
      assert.ok(lines.some((l) => l.msg === "compile statuses repaired"));
      assert.equal(readCurrentVersion(dir), "v2", "the migration publishes nothing");
      for (const team of teams) {
        assert.equal((await mock.stores.compileStatus.get(team, NET))?.compiledAt, new Date(clock).toISOString());
      }
      assert.equal((await rejections.get(NET)).statusFormat, 2);
      assert.deepEqual(await tick(), { published: false, why: "not_failing" }, "and then stays idle");
    });

    it("takes the monitor out again when an apply that raced the check published it back", async () => {
      await seedTheLiveMode();
      await tick();
      // An apply that read the remembered rejections before the check stored them publishes v3 with the monitor in.
      const teams = [...mock.stores.teams.teams.values()].map((t) =>
        toTeamRules({ slug: t.slug, revision: t.revision, monitors: JSON.stringify(t.monitors) }),
      );
      publishSnapshot(dir, compile(teams, NET, { previousVersion: "v2", scriptRoot: dir }).snapshot);
      assert.ok(engineNames("v3").includes(`acme: ${BAD.name}`));
      await relay("v2", null, GOOD);
      assert.deepEqual(await tick(), { published: true, version: "v4" });
      assert.deepEqual(engineNames("v4"), GOOD);
    });

    it("fails a run whose write lost to a concurrent one, without overwriting it, and the next check converges", async () => {
      await seedTheLiveMode();
      raceWrite = true;
      await assert.rejects(tick(), RejectionConflict);
      assert.equal(readCurrentVersion(dir), "v1", "nothing was published by the losing run");
      assert.deepEqual(await tick(), { published: true, version: "v2" });
      assert.deepEqual(engineNames("v2"), GOOD);
    });

    // The reviewer's two orderings, run as real concurrent invocations held at the point they described.
    it("does not roll back an apply that completed while a check was paused after its team scan", async () => {
      await seedTheLiveMode();
      await tick();
      await relay("v2", null, GOOD);
      afterScan = gate();
      const pausedAt = afterScan;
      const check = tick();
      await pausedAt.arrived;
      // While the check holds rules read before it, globex adds a monitor and its apply publishes v3.
      mock.seedMonitors("globex", [M("Treasury"), M("Vault"), M("Reserve")]);
      await apply("globex");
      assert.equal(readCurrentVersion(dir), "v3");
      pausedAt.open();
      const result = await check.then(
        (r) => r,
        (e: Error) => e,
      );
      assert.equal(
        readCurrentVersion(dir),
        "v3",
        `the check published nothing over the apply (${JSON.stringify(result instanceof Error ? result.message : result)})`,
      );
      assert.ok(engineNames("v3").includes("globex: Reserve"));
      assert.deepEqual(await tick(), { published: false, why: "not_failing" }, "and the next check leaves v3 alone");
      assert.equal(readCurrentVersion(dir), "v3");
    });

    it("never lets an older version's late status write replace a newer version's", async () => {
      await seedTheLiveMode();
      // The rejection tick publishes v2 without the monitor, then stalls before writing its statuses.
      beforeStatuses = gate();
      const pausedAt = beforeStatuses;
      const stale = tick();
      await pausedAt.arrived;
      assert.equal(readCurrentVersion(dir), "v2");
      // The engine is upgraded: the rejection lapses, a newer tick republishes the unchanged monitor in v3 and
      // finishes its status write and its marker.
      await relay("v2", null, GOOD, "1.8.0");
      assert.deepEqual(await tick(), { published: true, version: "v3" });
      assert.ok(engineNames("v3").includes(`acme: ${BAD.name}`));
      assert.equal((await rejections.get(NET)).statusVersion, "v3");
      // The v2 tick resumes. Its statuses are older than v3's, so they change nothing, and its marker write loses.
      pausedAt.open();
      await assert.rejects(stale, RejectionConflict);
      await relay("v3", null, [...GOOD, `acme: ${BAD.name}`], "1.8.0");
      assert.equal((await status("acme")).byName[BAD.name].state, "active", "status follows v3, which runs it");
      assert.deepEqual(await tick(), { published: false, why: "not_failing" });
      assert.equal((await status("acme")).byName[BAD.name].state, "active");
    });

    it("lets a repair that read a newer team revision win over a late write for the same version", async () => {
      await seedTheLiveMode();
      // The rejection tick publishes v2 without the monitor, then stalls before writing its statuses.
      beforeStatuses = gate();
      const pausedAt = beforeStatuses;
      const publisher = tick();
      await pausedAt.arrived;
      assert.equal(readCurrentVersion(dir), "v2");
      // acme adds a paused monitor: its revision moves on, the bad monitor and the published set stay as they are.
      const before = mock.team("acme").revision;
      mock.seedMonitors("acme", [BAD, M("Good"), M("Later", { enabled: false })]);
      assert.ok(mock.team("acme").revision > before);
      // A second tick finds v2's statuses unconfirmed and repairs them for acme's new revision.
      assert.deepEqual(await tick(), { published: false, why: "statuses repaired" });
      assert.equal((await rejections.get(NET)).statusVersion, "v2");
      // The publisher resumes with acme's older revision for the same version: it changes nothing, its marker loses.
      pausedAt.open();
      await assert.rejects(publisher, RejectionConflict);
      await relay("v2", null, GOOD);
      const acme = await status("acme");
      assert.equal(acme.body.revision, mock.team("acme").revision);
      assert.equal(acme.byName[BAD.name].state, "not_running", "the repair for the current revision stands");
      assert.deepEqual(await tick(), { published: false, why: "not_failing" });
      assert.equal((await status("acme")).byName[BAD.name].state, "not_running");
    });

    it("skips a scheduled event that arrives late, since a newer check supersedes it", async () => {
      await seedTheLiveMode();
      const late = new Date(clock - MAX_SCHEDULE_AGE_MS - 1).toISOString();
      assert.deepEqual(await compiler({ source: "aws.events", time: late }), { published: false, why: "late" });
      assert.equal(readCurrentVersion(dir), "v1");
      const onTime = new Date(clock - 5_000).toISOString();
      assert.deepEqual(await compiler({ source: "aws.events", time: onTime }), { published: true, version: "v2" });
    });
  });
});
