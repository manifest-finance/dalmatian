// The compiler's Lambda handler (src/compiler/lambda.ts): apply messages in, one snapshot out.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScanCommand } from "@aws-sdk/lib-dynamodb";
import type { SQSEvent } from "aws-lambda";
import { bundledNotifyScript, compile, readCurrentVersion } from "../../src/compiler/index.js";
import {
  compilerConfig,
  createCompilerHandler,
  DynamoTeamRulesSource,
  toTeamRules,
  type TeamRulesSource,
} from "../../src/compiler/lambda.js";
import { monitorFingerprint, type EngineRejection } from "../../src/compiler/rejections.js";
import { stopUnclaimed } from "../../src/compiler/unclaimed.js";
import type { TeamRules } from "../../src/compiler/types.js";
import { UNCLAIMED_STOPPED } from "../../src/domain/unclaimed.js";
import type { Gauge } from "../../src/metrics.js";
import type { Logger } from "../../src/log.js";
import { MemoryCompileStatusStore, MemoryEngineStatusStore, MemoryRejectionStore } from "../../src/store/memory.js";
import { monitor } from "./helpers.js";

const NET = "ethereum_mainnet";
let n = 0;
const event = (...bodies: unknown[]): SQSEvent =>
  ({
    Records: bodies.map((b) => ({ messageId: `m${++n}`, body: typeof b === "string" ? b : JSON.stringify(b) })),
  }) as SQSEvent;
const trigger = (team: string, revision: number, network = NET) => ({
  schema: "lookout.apply.v1",
  team,
  revision,
  network,
});

function recordingLogger() {
  const lines: { level: string; msg: string; fields?: Record<string, unknown> }[] = [];
  const logger: Logger = {
    info: (msg, fields) => lines.push({ level: "info", msg, fields }),
    error: (msg, fields) => lines.push({ level: "error", msg, fields }),
  };
  return { logger, lines };
}

describe("compiler Lambda", () => {
  describe("team items as compiler input", () => {
    const item = {
      pk: "TEAM#e2e",
      sk: "TEAM",
      slug: "e2e",
      name: "E2E",
      revision: 1,
      monitors: JSON.stringify([monitor()]),
    };

    it("uses the slug as the team ID when the item has no id (the staging team records)", () => {
      const t = toTeamRules(item);
      assert.equal(t.slug, "e2e");
      assert.equal(t.id, "e2e");
      assert.equal(t.monitors.length, 1);
      const { snapshot, errors } = compile([t], NET);
      assert.deepEqual(errors, []);
      assert.equal(snapshot.monitors[0].teamId, "e2e");
    });

    it("keeps an id the item does carry, and ignores an empty one", () => {
      assert.equal(toTeamRules({ ...item, id: "team_01ABC" }).id, "team_01ABC");
      assert.equal(toTeamRules({ ...item, id: "" }).id, "e2e");
    });

    it("turns unreadable monitors into that team's invalid_team error, not a failed compile", () => {
      const { snapshot, errors } = compile([toTeamRules({ ...item, monitors: "{not json" })], NET);
      assert.equal(snapshot.monitors.length, 0);
      assert.deepEqual(
        errors.map((e) => [e.team, e.code]),
        [["e2e", "invalid_team"]],
      );
    });

    it("scans every page of team items, consistently, sorted by slug", async () => {
      const inputs: any[] = [];
      const pages = [
        { Items: [{ ...item, slug: "zeta", pk: "TEAM#zeta" }], LastEvaluatedKey: { pk: "TEAM#zeta", sk: "TEAM" } },
        { Items: [item] },
      ];
      const db = {
        send: async (cmd: unknown) => {
          assert.ok(cmd instanceof ScanCommand);
          inputs.push(cmd.input);
          return pages[inputs.length - 1];
        },
      };
      const teams = await new DynamoTeamRulesSource(db as never, "lookout-staging-teams").teamRules();
      assert.deepEqual(
        teams.map((t) => [t.slug, t.id]),
        [
          ["e2e", "e2e"],
          ["zeta", "zeta"],
        ],
      );
      assert.equal(inputs.length, 2);
      assert.deepEqual(inputs[0].ExpressionAttributeValues, { ":team": "TEAM" });
      assert.equal(inputs[0].FilterExpression, "sk = :team");
      assert.equal(inputs[0].ConsistentRead, true);
      assert.deepEqual(inputs[1].ExclusiveStartKey, { pk: "TEAM#zeta", sk: "TEAM" });
    });
  });

  describe("the handler", () => {
    let dir: string;
    beforeEach(() => {
      dir = join(mkdtempSync(join(tmpdir(), "lookout-compiler-lambda-")), NET);
    });
    afterEach(() => rmSync(join(dir, ".."), { recursive: true, force: true }));

    const source = (teams: TeamRules[]): TeamRulesSource => ({ teamRules: async () => structuredClone(teams) });

    it("compiles every team and publishes the next version, with the notify script at the engine's path", async () => {
      const { logger, lines } = recordingLogger();
      const h = createCompilerHandler({
        source: source([toTeamRules({ slug: "e2e", monitors: JSON.stringify([monitor({ name: "big" })]) })]),
        snapshotDir: dir,
        engineStatus: new MemoryEngineStatusStore(),
        rejections: new MemoryRejectionStore(),
        network: NET,
        statuses: new MemoryCompileStatusStore(),
        logger,
      });
      assert.deepEqual(await h(event(trigger("e2e", 1))), { batchItemFailures: [] });
      assert.equal(readCurrentVersion(dir), "v1");
      assert.equal(readFileSync(join(dir, "v1/triggers/scripts/lookout_notify.py"), "utf8"), bundledNotifyScript());
      const triggers = readFileSync(join(dir, "v1/triggers/e2e_big_notify.json"), "utf8");
      assert.ok(triggers.includes(`${dir}/v1/triggers/scripts/lookout_notify.py`), "script path as the engine sees it");
      const published = lines.find((l) => l.msg === "snapshot published");
      assert.equal(published?.fields?.version, "v1");
      assert.equal(published?.fields?.monitors, 1);

      await h(event(trigger("e2e", 2)));
      assert.equal(readCurrentVersion(dir), "v2");
    });

    it("acknowledges another network's messages and malformed ones without compiling", async () => {
      let reads = 0;
      const { logger, lines } = recordingLogger();
      const h = createCompilerHandler({
        source: { teamRules: async () => (reads++, []) },
        snapshotDir: dir,
        engineStatus: new MemoryEngineStatusStore(),
        rejections: new MemoryRejectionStore(),
        network: NET,
        statuses: new MemoryCompileStatusStore(),
        logger,
      });
      assert.deepEqual(await h(event(trigger("e2e", 1, "base"), "not json", { schema: "other" })), {
        batchItemFailures: [],
      });
      assert.equal(reads, 0);
      assert.equal(readCurrentVersion(dir), null);
      assert.equal(lines.filter((l) => l.msg === "malformed apply message dropped").length, 2);
    });

    it("fails only this network's messages when the store read fails, so SQS retries them", async () => {
      const { logger, lines } = recordingLogger();
      const h = createCompilerHandler({
        source: { teamRules: async () => Promise.reject(new Error("throttled")) },
        snapshotDir: dir,
        engineStatus: new MemoryEngineStatusStore(),
        rejections: new MemoryRejectionStore(),
        network: NET,
        statuses: new MemoryCompileStatusStore(),
        logger,
      });
      const e = event(trigger("e2e", 1), trigger("e2e", 1, "base"), trigger("acme", 3));
      const out = await h(e);
      assert.deepEqual(
        out.batchItemFailures.map((f) => f.itemIdentifier),
        [e.Records[0].messageId, e.Records[2].messageId],
      );
      assert.equal(lines.find((l) => l.level === "error")?.fields?.error, "throttled");
    });

    it("publishes the monitors that compiled and logs the ones left out", async () => {
      const { logger, lines } = recordingLogger();
      const h = createCompilerHandler({
        source: source([
          toTeamRules({
            slug: "e2e",
            monitors: JSON.stringify([monitor({ name: "ok" }), monitor({ name: "bad", address: "0x1" })]),
          }),
        ]),
        snapshotDir: dir,
        engineStatus: new MemoryEngineStatusStore(),
        rejections: new MemoryRejectionStore(),
        network: NET,
        statuses: new MemoryCompileStatusStore(),
        logger,
      });
      assert.deepEqual(await h(event(trigger("e2e", 1))), { batchItemFailures: [] });
      assert.equal(readCurrentVersion(dir), "v1");
      const leftOut = lines.find((l) => l.msg === "monitors left out of the snapshot");
      assert.deepEqual(
        (leftOut?.fields?.errors as { monitor: string }[]).map((e) => e.monitor),
        ["bad"],
      );
    });

    // Two teams on one shared contract. A conflict reaches the compiler only when two applies race past the
    // plan-time check (app.ts); the compiler then keeps the declaration the published snapshot holds.
    const SHARED = "0x1111111111111111111111111111111111111111";
    const sweeps = (name: string, declaration: string) =>
      monitor({ name, address: SHARED, events: undefined, functions: [declaration] });
    const rules = (slug: string, revision: number, monitors: ReturnType<typeof monitor>[]) =>
      toTeamRules({ slug, revision, monitors: JSON.stringify(monitors) });

    it("keeps the published declaration on a cross-team conflict and records the newcomer's error for its status", async () => {
      const statuses = new MemoryCompileStatusStore();
      let teams = [rules("acme", 1, [sweeps("Sweeps", "function sweep(address token, address to)")])];
      const h = createCompilerHandler({
        source: { teamRules: async () => structuredClone(teams) },
        snapshotDir: dir,
        engineStatus: new MemoryEngineStatusStore(),
        rejections: new MemoryRejectionStore(),
        network: NET,
        statuses,
        logger: recordingLogger().logger,
      });
      await h(event(trigger("acme", 1)));
      const acme = await statuses.get("acme", NET);
      assert.deepEqual([acme?.version, acme?.revision, acme?.errors], ["v1", 1, []]);
      assert.ok(
        acme?.compiledAt && !Number.isNaN(Date.parse(acme.compiledAt)),
        "a clean compile is recorded with its time",
      );

      teams = [...teams, rules("globex", 4, [sweeps("Sweeps2", "function sweep(address a, address b)")])];
      assert.deepEqual(await h(event(trigger("globex", 4))), { batchItemFailures: [] });
      assert.equal(readCurrentVersion(dir), "v2");
      assert.ok(readFileSync(join(dir, "v2/monitors/acme_sweeps.json"), "utf8").includes('"token"'));
      assert.throws(() => readFileSync(join(dir, "v2/monitors/globex_sweeps2.json")), /ENOENT/);
      assert.deepEqual((await statuses.get("acme", NET))?.errors, []);
      const globex = await statuses.get("globex", NET);
      assert.deepEqual(
        [globex?.version, globex?.revision, globex?.errors.map((e) => e.monitor)],
        ["v2", 4, ["Sweeps2"]],
      );
      assert.match(globex!.errors[0].reason, /already live with different parameter names/);
      assert.doesNotMatch(globex!.errors[0].reason, /acme|token/);

      // Fixed: the team's record is clean on the next compile.
      teams = [teams[0], rules("globex", 5, [sweeps("Sweeps2", "function sweep(address token, address to)")])];
      await h(event(trigger("globex", 5)));
      const fixed = await statuses.get("globex", NET);
      assert.deepEqual([fixed?.version, fixed?.revision, fixed?.errors], ["v3", 5, []]);
      assert.ok(readFileSync(join(dir, "v3/monitors/globex_sweeps2.json"), "utf8").includes('"token"'));
    });

    describe("records carried forward", () => {
      const T0 = Date.parse("2026-12-21T10:00:00Z");
      const at = (ms: number) => new Date(ms).toISOString();
      const handler = (teams: () => TeamRules[], clock: () => number) => {
        const statuses = new MemoryCompileStatusStore();
        return {
          statuses,
          h: createCompilerHandler({
            source: { teamRules: async () => structuredClone(teams()) },
            snapshotDir: dir,
            engineStatus: new MemoryEngineStatusStore(),
            rejections: new MemoryRejectionStore(),
            network: NET,
            statuses,
            logger: recordingLogger().logger,
            now: clock,
          }),
        };
      };
      const record = async (statuses: MemoryCompileStatusStore, team: string) => {
        const r = await statuses.get(team, NET);
        return [r?.version, r?.revision, r?.compiledAt];
      };

      it("keeps an unchanged team's version and compiled_at when another team applies", async () => {
        let clock = T0;
        let teams = [rules("acme", 1, [monitor({ name: "a" })]), rules("globex", 3, [monitor({ name: "g" })])];
        const { h, statuses } = handler(
          () => teams,
          () => clock,
        );
        await h(event(trigger("acme", 1)));
        assert.deepEqual(await record(statuses, "globex"), ["v1", 3, at(T0)]);

        clock = T0 + 60_000;
        teams = [rules("acme", 2, [monitor({ name: "a" }), monitor({ name: "a2" })]), teams[1]];
        await h(event(trigger("acme", 2)));
        assert.equal(readCurrentVersion(dir), "v2");
        assert.deepEqual(await record(statuses, "acme"), ["v2", 2, at(clock)], "the team that applied: new version");
        assert.deepEqual(await record(statuses, "globex"), ["v1", 3, at(T0)], "the unchanged team keeps its own");

        // A third apply by acme: globex still keeps the version its revision first compiled clean in.
        clock = T0 + 120_000;
        teams = [rules("acme", 3, [monitor({ name: "a" })]), teams[1]];
        await h(event(trigger("acme", 3)));
        assert.deepEqual(await record(statuses, "acme"), ["v3", 3, at(clock)]);
        assert.deepEqual(await record(statuses, "globex"), ["v1", 3, at(T0)]);
      });

      it("writes the new version for the same revision when the compile result changed", async () => {
        const CLAIM_BY = T0 + 30_000;
        let clock = T0;
        let claimBy: number | undefined = CLAIM_BY;
        const teams = () => [
          toTeamRules({
            slug: "a-1",
            revision: 1,
            monitors: JSON.stringify([monitor({ name: "m" })]),
            claim_by: claimBy,
          }),
        ];
        const { h, statuses } = handler(teams, () => clock);
        await h(event(trigger("a-1", 1)));
        assert.deepEqual(await record(statuses, "a-1"), ["v1", 1, at(T0)]);

        // Same revision, now stopped: a new error, so the new version and time.
        clock = CLAIM_BY;
        assert.deepEqual(await h({}), { published: true, version: "v2" });
        assert.deepEqual(await record(statuses, "a-1"), ["v2", 1, at(clock)]);
        assert.deepEqual((await statuses.get("a-1", NET))?.errors, [{ monitor: null, reason: UNCLAIMED_STOPPED }]);

        // Claimed again at the same revision: clean once more, which differs from the stopped record.
        clock = CLAIM_BY + 60_000;
        claimBy = undefined;
        assert.deepEqual(await h({}), { published: true, version: "v3" });
        assert.deepEqual(await record(statuses, "a-1"), ["v3", 1, at(clock)]);
      });

      it("writes the new version over a record from the older format, with no compiled_at", async () => {
        let clock = T0;
        let teams = [rules("acme", 1, [monitor({ name: "a" })]), rules("globex", 3, [monitor({ name: "g" })])];
        const { h, statuses } = handler(
          () => teams,
          () => clock,
        );
        await h(event(trigger("acme", 1)));
        // As the compiler wrote records before it recorded compiled_at.
        await statuses.replace(NET, new Map([["globex", { version: "v1", revision: 3, errors: [] }]]));

        clock = T0 + 60_000;
        teams = [rules("acme", 2, [monitor({ name: "a2" })]), teams[1]];
        await h(event(trigger("acme", 2)));
        assert.deepEqual(await record(statuses, "globex"), ["v2", 3, at(clock)]);
      });

      it("writes the new version over a record from a later or unreadable version", async () => {
        let clock = T0;
        let teams = [
          rules("acme", 1, [monitor({ name: "a" })]),
          rules("globex", 3, [monitor({ name: "g" })]),
          rules("initech", 2, [monitor({ name: "i" })]),
        ];
        const { h, statuses } = handler(
          () => teams,
          () => clock,
        );
        await h(event(trigger("acme", 1)));
        // Same revision and result, but versions this compile cannot be after or cannot read.
        await statuses.replace(
          NET,
          new Map([
            ["globex", { version: "v9", revision: 3, errors: [], compiledAt: at(T0 - 60_000) }],
            ["initech", { version: "latest", revision: 2, errors: [], compiledAt: at(T0 - 60_000) }],
          ]),
        );

        clock = T0 + 60_000;
        teams = [rules("acme", 2, [monitor({ name: "a2" })]), teams[1], teams[2]];
        await h(event(trigger("acme", 2)));
        assert.deepEqual(await record(statuses, "globex"), ["v2", 3, at(clock)]);
        assert.deepEqual(await record(statuses, "initech"), ["v2", 2, at(clock)]);
      });
    });

    it("keeps the published functions when an address goes over the budget, and leaves out the newcomer", async () => {
      const statuses = new MemoryCompileStatusStore();
      const fns = (from: number, n: number) => Array.from({ length: n }, (_, i) => `function f${from + i}(uint256 x)`);
      let teams = [
        rules("acme", 1, [monitor({ name: "Calls", address: SHARED, events: undefined, functions: fns(0, 60) })]),
      ];
      const h = createCompilerHandler({
        source: { teamRules: async () => structuredClone(teams) },
        snapshotDir: dir,
        engineStatus: new MemoryEngineStatusStore(),
        rejections: new MemoryRejectionStore(),
        network: NET,
        statuses,
        logger: recordingLogger().logger,
      });
      await h(event(trigger("acme", 1)));
      teams = [
        ...teams,
        rules("globex", 2, [monitor({ name: "More", address: SHARED, events: undefined, functions: fns(60, 5) })]),
      ];
      await h(event(trigger("globex", 2)));
      assert.ok(readFileSync(join(dir, "v2/monitors/acme_calls.json"), "utf8").length > 0);
      assert.deepEqual((await statuses.get("acme", NET))?.errors, []);
      assert.deepEqual(
        (await statuses.get("globex", NET))?.errors.map((e) => e.monitor),
        ["More"],
      );
    });

    describe("unclaimed teams", () => {
      const CLAIM_BY = 1_000_000;
      const withClaimBy = (claimBy?: number) =>
        toTeamRules({
          slug: "a-1",
          revision: 1,
          monitors: JSON.stringify([monitor({ name: "m" })]),
          ...(claimBy === undefined ? {} : { claim_by: claimBy }),
        });

      it("stopUnclaimed empties a team whose window has passed and leaves the others alone", () => {
        const late = withClaimBy(CLAIM_BY);
        const early = { ...withClaimBy(CLAIM_BY + 1), slug: "a-2" };
        const none = { ...withClaimBy(undefined), slug: "acme" };
        const out = stopUnclaimed([late, early, none], CLAIM_BY);
        assert.deepEqual(out.teams[0], { ...late, monitors: [] });
        assert.equal(out.teams[1], early);
        assert.equal(out.teams[2], none);
        assert.deepEqual(out.errors, [
          { team: "a-1", monitor: null, index: null, code: "unclaimed_expired", reason: UNCLAIMED_STOPPED },
        ]);
        assert.equal(late.monitors.length, 1, "the input is not changed");
      });

      it("stopUnclaimed leaves a team with no monitors untouched and reports nothing", () => {
        const empty = { ...withClaimBy(CLAIM_BY), monitors: [] };
        const out = stopUnclaimed([empty], CLAIM_BY + 1);
        assert.equal(out.teams[0], empty);
        assert.deepEqual(out.errors, []);
      });

      it("a run over a removed unclaimed team's tombstone records no error", async () => {
        const statuses = new MemoryCompileStatusStore();
        const { logger, lines } = recordingLogger();
        // As removeUnclaimedTeam leaves the item, and with claim_by still on it, as an older tombstone could be.
        const tombstone = toTeamRules({
          slug: "a-1",
          revision: 2,
          monitors: "[]",
          channels: {},
          deleted_at: CLAIM_BY,
          claim_by: CLAIM_BY,
          delete_at: CLAIM_BY,
        });
        const live = rules("e2e", 1, [monitor({ name: "m" })]);
        const h = createCompilerHandler({
          source: source([tombstone, live]),
          snapshotDir: dir,
          engineStatus: new MemoryEngineStatusStore(),
          rejections: new MemoryRejectionStore(),
          network: NET,
          statuses,
          logger,
          now: () => CLAIM_BY + 1,
        });
        assert.deepEqual(await h(event(trigger("e2e", 1))), { batchItemFailures: [] });
        assert.deepEqual((await statuses.get("a-1", NET))?.errors, []);
        // Without the folder, whose random name can hold the slug too: /tmp/lookout-compiler-lambda-1zrq4j.
        const logged = (l: (typeof lines)[number]) => JSON.stringify({ ...l.fields, target: undefined });
        assert.deepEqual(
          lines.filter((l) => l.level === "error" || logged(l).includes("a-1")),
          [],
        );
      });

      it("a scheduled run drops the monitor and records the reason; a claim brings it back", async () => {
        let team: TeamRules = withClaimBy(CLAIM_BY);
        let clock = CLAIM_BY - 1;
        const statuses = new MemoryCompileStatusStore();
        const points: { name: string; value: number }[] = [];
        const gauge: Gauge = (name, _d, value) => points.push({ name, value });
        const { logger } = recordingLogger();
        const h = createCompilerHandler({
          source: { teamRules: async () => [structuredClone(team)] },
          snapshotDir: dir,
          engineStatus: new MemoryEngineStatusStore(),
          rejections: new MemoryRejectionStore(),
          network: NET,
          statuses,
          logger,
          now: () => clock,
          gauge,
        });
        const published = () =>
          readdirSync(join(dir, readCurrentVersion(dir)!, "triggers")).filter((f) => f.endsWith("_notify.json"));
        await h(event(trigger("a-1", 1)));
        assert.equal(published().length, 1);

        clock = CLAIM_BY;
        assert.deepEqual(await h({}), { published: true, version: "v2" });
        assert.equal(published().length, 0);
        assert.deepEqual((await statuses.get("a-1", NET))?.errors, [{ monitor: null, reason: UNCLAIMED_STOPPED }]);
        assert.equal(
          points.filter((p) => p.name === "TeamsWithMonitors").at(-1)?.value,
          1,
          "gauge counts the stored monitors",
        );
        assert.equal(points.filter((p) => p.name === "MonitorsExcluded").at(-1)?.value, 0);

        team = withClaimBy(undefined);
        assert.deepEqual(await h({}), { published: true, version: "v3" });
        assert.equal(published().length, 1);
        assert.deepEqual((await statuses.get("a-1", NET))?.errors, []);
      });
    });

    // infra/alarms.tf alarms on each of these two gauges.
    describe("the gauges of monitors left out", () => {
      const NOW = 1_000_000;
      const bad = (name: string, more = {}) => monitor({ name, address: "0x1", ...more });
      const remembered = (team: string, m: ReturnType<typeof monitor>): EngineRejection => ({
        team,
        monitor: m.name,
        fingerprint: monitorFingerprint(m),
        engineVersion: "1.7.0",
        rulesVersion: "v1",
        since: "2026-12-07T19:02:01Z",
        detail: "has an invalid expression",
      });

      /** An apply, then a scheduled run that finds nothing to publish; both must report the same. */
      async function leftOut(teams: TeamRules[], rejected: EngineRejection[] = []) {
        const points: { name: string; value: number }[] = [];
        const rejections = new MemoryRejectionStore();
        await rejections.put(NET, { rejections: rejected, statusVersion: null }, 0);
        const { logger, lines } = recordingLogger();
        const h = createCompilerHandler({
          source: source(teams),
          snapshotDir: dir,
          engineStatus: new MemoryEngineStatusStore(),
          rejections,
          network: NET,
          statuses: new MemoryCompileStatusStore(),
          logger,
          now: () => NOW,
          gauge: (name, _d, value) => points.push({ name, value }),
        });
        assert.deepEqual(await h(event(trigger("acme", 1))), { batchItemFailures: [] });
        assert.equal(((await h({})) as { published: boolean }).published, false);
        const values = (name: string) => points.filter((p) => p.name === name).map((p) => p.value);
        const [excluded, engineRejected] = [values("MonitorsExcluded"), values("MonitorsEngineRejected")];
        assert.equal(excluded.length, 2);
        assert.equal(excluded[0], excluded[1]);
        assert.equal(engineRejected.length, 2);
        assert.equal(engineRejected[0], engineRejected[1]);
        const line = lines.find((l) => l.msg === "monitors left out of the snapshot");
        return {
          excluded: excluded[0],
          engineRejected: engineRejected[0],
          codes: ((line?.fields?.errors ?? []) as { code: string }[]).map((e) => e.code),
        };
      }

      it("are 0 when every monitor is used", async () => {
        assert.deepEqual(await leftOut([rules("acme", 1, [monitor({ name: "ok" })])]), {
          excluded: 0,
          engineRejected: 0,
          codes: [],
        });
      });

      it("count an engine rejection apart from a monitor the compiler cannot use, and log the latter first", async () => {
        const refused = monitor({ name: "refused" });
        const teams = [rules("acme", 1, [refused, monitor({ name: "ok" })]), rules("globex", 1, [bad("bad")])];
        assert.deepEqual(await leftOut(teams, [remembered("acme", refused)]), {
          excluded: 1,
          engineRejected: 1,
          codes: ["invalid_address", "engine_rejected"],
        });
      });

      it("log at most 50 errors, and cut engine rejections rather than the compiler's own", async () => {
        const refused = Array.from({ length: 60 }, (_, i) => monitor({ name: `refused ${i}` }));
        // compile() sorts by team, so without the reordering globex's error would come after the 50th.
        const teams = [rules("acme", 1, refused), rules("globex", 1, [bad("bad")])];
        const rejected = refused.map((m) => remembered("acme", m));
        assert.deepEqual(await leftOut(teams, rejected), {
          excluded: 1,
          engineRejected: 60,
          codes: ["invalid_address", ...Array<string>(49).fill("engine_rejected")],
        });
      });

      it("count a team left out whole once", async () => {
        const damaged = toTeamRules({ slug: "globex", revision: 1, monitors: "{" });
        const out = await leftOut([rules("acme", 1, [monitor({ name: "ok" })]), damaged]);
        assert.deepEqual(out, { excluded: 1, engineRejected: 0, codes: ["invalid_team"] });
      });

      it("count an unclaimed team's monitor until the team is stopped, and nothing of it afterwards", async () => {
        const unclaimed = (claimBy: number) => ({ ...rules("a-1", 1, [bad("bad")]), claimBy });
        assert.equal((await leftOut([unclaimed(NOW + 1)])).excluded, 1);
        assert.deepEqual(await leftOut([unclaimed(NOW)]), {
          excluded: 0,
          engineRejected: 0,
          codes: ["unclaimed_expired"],
        });
      });

      it("leave out a paused monitor, though the log still lists it", async () => {
        const teams = [rules("acme", 1, [bad("paused", { enabled: false }), monitor({ name: "ok" })])];
        assert.deepEqual(await leftOut(teams), { excluded: 0, engineRejected: 0, codes: ["invalid_address"] });
      });

      it("count a monitor with several errors once", async () => {
        const two = monitor({ name: "two", address: undefined, addresses: ["0x1", "0x2"] });
        const out = await leftOut([rules("acme", 1, [two, bad("one")])]);
        assert.ok(out.codes.length > 2, "the monitor has more than one error");
        assert.equal(out.excluded, 2);
      });
    });

    it("fails the batch when the compile errors cannot be recorded, so SQS retries it", async () => {
      const { logger } = recordingLogger();
      const h = createCompilerHandler({
        source: source([rules("e2e", 1, [monitor({ name: "bad", address: "0x1" })])]),
        snapshotDir: dir,
        engineStatus: new MemoryEngineStatusStore(),
        rejections: new MemoryRejectionStore(),
        network: NET,
        statuses: { get: async () => null, replace: async () => Promise.reject(new Error("throttled")) },
        logger,
      });
      const e = event(trigger("e2e", 1));
      assert.deepEqual((await h(e)).batchItemFailures, [{ itemIdentifier: e.Records[0].messageId }]);
    });
  });

  it("needs the teams table, the snapshot directory and the network", () => {
    assert.throws(() => compilerConfig({ LOOKOUT_TEAMS_TABLE: "t" }), /LOOKOUT_SNAPSHOT_DIR, LOOKOUT_NETWORK/);
    assert.deepEqual(
      compilerConfig({ LOOKOUT_TEAMS_TABLE: "t", LOOKOUT_SNAPSHOT_DIR: "/mnt/snapshots/x", LOOKOUT_NETWORK: "x" }),
      { table: "t", snapshotDir: "/mnt/snapshots/x", network: "x", engineStaleSeconds: 180 },
    );
  });
});
