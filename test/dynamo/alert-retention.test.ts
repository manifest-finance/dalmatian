// Alert retention on DynamoDB Local: what the store writes and hides, and the two operator scripts that bring alerts
// stored before the TTL under it. The tables here have no TTL switched on, so DynamoDB Local deletes nothing itself.
// Runs with DYNAMODB_ENDPOINT, as dynamo.test.ts does.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { CreateTableCommand, DynamoDBClient, UpdateTimeToLiveCommand } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  ScanCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import { BackfillRefused, backfillExpiry, checkTarget, seedLastAlerts } from "../../scripts/lib/alert-backfill.js";
import { MemoryChannelSource } from "../../src/alerts/channels.js";
import { alertExpiresAt } from "../../src/domain/alert-retention.js";
import { documentClient, DynamoAlertStore, DynamoTeamStore } from "../../src/store/dynamo.js";
import { tableDefinitions } from "../../src/store/dynamo-tables.js";
import { alertRetentionTests, KEPT, NOW, storedAlert } from "../support/alert-history.js";

const endpoint = process.env.DYNAMODB_ENDPOINT;
const DAY = 24 * 3600_000;
/** What DynamoDB Local puts in every table's ARN. It keeps tables per region, so the client uses that region too. */
const LOCAL = { account: "000000000000", region: "ddblocal" };
const config = {
  endpoint,
  region: LOCAL.region,
  credentials: { accessKeyId: "local", secretAccessKey: "local" },
};
const fast = { rate: 100_000 };

(endpoint ? describe : describe.skip)("alert retention on DynamoDB Local", () => {
  let client: DynamoDBClient;
  let db: DynamoDBDocumentClient;

  before(() => {
    client = new DynamoDBClient(config);
    db = documentClient(config);
  });

  const createTable = async () => {
    const table = `lookout-t${randomBytes(4).toString("hex")}-alerts`;
    const def = tableDefinitions({ teams: "x", plans: "x", alerts: table }).find((d) => d.TableName === table)!;
    await client.send(new CreateTableCommand(def));
    return table;
  };
  const items = async (table: string) =>
    (await db.send(new ScanCommand({ TableName: table, ConsistentRead: true }))).Items!;
  const ttlOn = (table: string) =>
    client.send(
      new UpdateTimeToLiveCommand({
        TableName: table,
        TimeToLiveSpecification: { AttributeName: "expires_at", Enabled: true },
      }),
    );
  /** An alert as the store wrote it before alerts had an expiry. */
  const putOld = async (table: string, team: string, a: ReturnType<typeof storedAlert>) => {
    const Item = { team, sk: `${a.at}#${a.id}`, team_monitor: JSON.stringify([team, a.monitor]), ...a, log_index: 3 };
    await db.send(new PutCommand({ TableName: table, Item }));
    return Item;
  };

  describe("the store", () => {
    let table: string;
    before(async () => {
      table = await createTable();
    });
    alertRetentionTests(() => new DynamoAlertStore(db, table));

    it("writes the expiry with the alert, and a repeated write changes nothing", async () => {
      const store = new DynamoAlertStore(db, table);
      const a = storedAlert("w1", "A", NOW);
      await store.record("writer", a);
      await store.record("writer", { ...a, summary: "again" });
      const { Item } = await db.send(
        new GetCommand({ TableName: table, Key: { team: "writer", sk: `${a.at}#${a.id}` } }),
      );
      assert.equal(Item!.expires_at, (NOW + KEPT) / 1000);
      assert.equal(Item!.summary, a.summary);
      assert.deepEqual(await store.list("writer", { limit: 1, now: NOW }), [a], "the API's shape has no expiry");
    });

    it("stores a last-alert date with no expiry, outside the by-monitor index", async () => {
      const store = new DynamoAlertStore(db, table);
      await store.recordLastAlert("dated", "A", new Date(NOW).toISOString());
      const { Item } = await db.send(new GetCommand({ TableName: table, Key: { team: "last#dated", sk: "A" } }));
      assert.deepEqual(Item, { team: "last#dated", sk: "A", last_alert_at: new Date(NOW).toISOString() });
    });
  });

  describe("backfillExpiry", () => {
    it("counts in a dry run and writes nothing", async () => {
      const table = await createTable();
      const store = new DynamoAlertStore(db, table);
      await putOld(table, "acme", storedAlert("1", "A", NOW - DAY));
      await putOld(table, "acme", storedAlert("2", "A", NOW - KEPT - DAY));
      await store.record("acme", storedAlert("3", "A", NOW));
      await store.recordLastAlert("acme", "A", new Date(NOW).toISOString());
      const before = await items(table);
      assert.deepEqual(await backfillExpiry(db, table, { ...fast, run: false, now: () => NOW }), {
        alerts: 3,
        had_expiry: 1,
        missing: 2,
        missing_past_90_days: 1,
        set: 0,
        changed_meanwhile: 0,
        unreadable: 0,
        last_alert_dates: 1,
        finished: true,
      });
      assert.deepEqual(await items(table), before);
    });

    it("sets only the expiry, only where it is missing, over many pages; a repeat finds nothing", async () => {
      const table = await createTable();
      const store = new DynamoAlertStore(db, table);
      const old = [];
      for (let i = 0; i < 230; i++)
        old.push(await putOld(table, `t${i % 7}`, storedAlert(`${i}`, "A", NOW - i * 1000)));
      const other = { ...(await putOld(table, "kept", storedAlert("k", "A", NOW))), expires_at: 4_000_000_000 };
      await db.send(new PutCommand({ TableName: table, Item: other }));
      await putOld(table, "bad", { ...storedAlert("b", "A", NOW), at: "soon" });
      await store.recordLastAlert("t0", "A", new Date(NOW).toISOString());

      const n = await backfillExpiry(db, table, { ...fast, run: true, now: () => NOW });
      assert.deepEqual([n.alerts, n.missing, n.set, n.unreadable, n.had_expiry], [232, 231, 230, 1, 1]);
      const after = await items(table);
      for (const o of old) {
        const now = after.find((i) => i.team === o.team && i.sk === o.sk);
        assert.deepEqual(now, { ...o, expires_at: alertExpiresAt(o.at) });
      }
      assert.deepEqual(
        after.find((i) => i.team === "kept"),
        other,
      );
      assert.equal(after.find((i) => i.team === "bad")!.expires_at, undefined);
      assert.deepEqual(
        after.filter((i) => i.team === "last#t0"),
        [{ team: "last#t0", sk: "A", last_alert_at: new Date(NOW).toISOString() }],
      );

      const again = await backfillExpiry(db, table, { ...fast, run: true, now: () => NOW });
      assert.deepEqual([again.missing, again.set, again.had_expiry], [1, 0, 231]);
    });

    it("counts an alert whose time is not a full ISO time as unreadable, and gives it no expiry", async () => {
      const table = await createTable();
      // Date.parse reads most of these as a date, some of them decades ago.
      const times = ["1", "2001", "2026-12-01", "Dec 1 2026", "2026-12-01T12:00:00", "2026-13-01T12:00:00Z", 1, null];
      for (const [i, at] of times.entries())
        await putOld(table, "acme", { ...storedAlert(`${i}`, "A", NOW), at: at as string });
      const good = await putOld(table, "acme", { ...storedAlert("ok", "A", NOW), at: "2027-06-01T14:00:00+02:00" });
      const n = await backfillExpiry(db, table, { ...fast, run: true, now: () => NOW });
      assert.deepEqual([n.missing, n.unreadable, n.missing_past_90_days, n.set], [9, 8, 0, 1]);
      const expiring = (await items(table)).filter((i) => i.expires_at !== undefined);
      assert.deepEqual(expiring, [{ ...good, expires_at: (NOW + KEPT) / 1000 }]);
      const dated = await seedLastAlerts(db, table, new MemoryChannelSource(), { ...fast, run: false });
      assert.equal(dated.alerts, 1, "the seed takes no date from them either");
    });

    it("never recreates an alert deleted, or overwrites an expiry set, between the read and the write", async () => {
      const table = await createTable();
      const gone = await putOld(table, "acme", storedAlert("1", "A", NOW));
      const set = await putOld(table, "acme", storedAlert("2", "A", NOW));
      // The scan reads one page; both change before the first write.
      let steps = 0;
      const sleep = async () => {
        if (++steps !== 1) return;
        await db.send(new DeleteCommand({ TableName: table, Key: { team: gone.team, sk: gone.sk } }));
        await db.send(
          new UpdateCommand({
            TableName: table,
            Key: { team: set.team, sk: set.sk },
            UpdateExpression: "SET expires_at = :e",
            ExpressionAttributeValues: { ":e": 1 },
          }),
        );
      };
      const n = await backfillExpiry(db, table, { rate: 0.001, run: true, sleep });
      assert.deepEqual([n.missing, n.set, n.changed_meanwhile], [2, 0, 2]);
      assert.deepEqual(await items(table), [{ ...set, expires_at: 1 }]);
    });

    it("stops when told to, says so, and a repeat finishes", async () => {
      const table = await createTable();
      for (let i = 0; i < 10; i++) await putOld(table, "acme", storedAlert(`${i}`, "A", NOW - i * 1000));
      const stop = new AbortController();
      let steps = 0;
      const sleep = async () => {
        if (++steps === 4) stop.abort();
      };
      const first = await backfillExpiry(db, table, { rate: 0.001, run: true, sleep, signal: stop.signal });
      assert.equal(first.finished, false);
      assert.ok(first.set > 0 && first.set < 10, `set ${first.set}`);
      const second = await backfillExpiry(db, table, { ...fast, run: true });
      assert.deepEqual([second.had_expiry, second.set, second.finished], [first.set, 10 - first.set, true]);
    });

    it("spaces its writes at the rate given", async () => {
      const table = await createTable();
      for (let i = 0; i < 5; i++) await putOld(table, "acme", storedAlert(`${i}`, "A", NOW - i * 1000));
      const began = Date.now();
      await backfillExpiry(db, table, { rate: 20, run: true });
      assert.ok(Date.now() - began >= 230, "one scan page and five writes, 50 ms apart");
    });
  });

  describe("seedLastAlerts", () => {
    const exists = (monitors: Record<string, string[]>) =>
      new MemoryChannelSource(
        Object.fromEntries(
          Object.entries(monitors).map(([team, names]) => [
            team,
            { channels: {}, monitors: Object.fromEntries(names.map((n) => [n, []])) },
          ]),
        ),
      );

    it("stores each live monitor's latest date, never moves one back, and skips what was deleted", async () => {
      const table = await createTable();
      const store = new DynamoAlertStore(db, table);
      const at = (days: number) => new Date(NOW - days * DAY).toISOString();
      for (const [team, id, monitor, days] of [
        ["acme", "1", "A", 30],
        ["acme", "2", "A", 10],
        ["acme", "3", "A", 20],
        ["acme", "4", "B", 40],
        ["acme", "5", "deleted", 5],
        ["gone", "6", "A", 5],
      ] as const)
        await putOld(table, team, storedAlert(id, monitor, NOW - days * DAY));
      await store.recordLastAlert("acme", "B", at(1));
      const alerts = (await items(table)).filter((i) => i.team_monitor);

      const live = exists({ acme: ["A", "B"] });
      const dry = await seedLastAlerts(db, table, live, { ...fast, run: false });
      assert.deepEqual(dry, {
        alerts: 6,
        monitors: 4,
        deleted: 2,
        had_date: 1,
        missing: 1,
        set: 0,
        changed_meanwhile: 0,
        finished: true,
      });
      assert.deepEqual(await store.lastAlerts("acme"), new Map([["B", at(1)]]));

      assert.equal((await seedLastAlerts(db, table, live, { ...fast, run: true })).set, 1);
      assert.deepEqual(
        await store.lastAlerts("acme"),
        new Map([
          ["A", at(10)],
          ["B", at(1)],
        ]),
      );
      assert.deepEqual(await store.lastAlerts("gone"), new Map());
      assert.deepEqual(
        (await items(table)).filter((i) => i.team_monitor),
        alerts,
        "no alert changed",
      );
      const again = await seedLastAlerts(db, table, live, { ...fast, run: true });
      assert.deepEqual([again.missing, again.set, again.had_date], [0, 0, 2]);
      // What the seed is for: the date is still there once the alerts are not.
      assert.equal((await store.summary("acme", ["A"], NOW + KEPT)).get("A")!.lastAlertAt, at(10));
    });

    it("leaves no date for a monitor deleted between its check and the write", async () => {
      const table = await createTable();
      const store = new DynamoAlertStore(db, table);
      await putOld(table, "acme", storedAlert("1", "A", NOW));
      await putOld(table, "acme", storedAlert("2", "B", NOW));
      const live = exists({ acme: ["A", "B"] });
      const racing = {
        async monitorChannels(team: string, monitor: string) {
          const found = await live.monitorChannels(team, monitor);
          if (monitor === "A" && found) {
            // An apply that deletes A: the monitor set first, then the dates, all before the seed writes.
            delete live.teams.acme.monitors.A;
            await store.forgetLastAlerts("acme", ["A"]);
          }
          return found;
        },
      };
      const n = await seedLastAlerts(db, table, racing, { ...fast, run: true });
      assert.deepEqual([n.monitors, n.deleted, n.set, n.finished], [2, 1, 1, true]);
      assert.deepEqual([...(await store.lastAlerts("acme")).keys()], ["B"]);
    });

    it("keeps a date the router wrote meanwhile, for a live monitor and for one deleted and created again", async () => {
      const later = new Date(NOW + 1000).toISOString();
      const run = async (looks: (router: () => Promise<void>) => (() => Promise<boolean>)[]) => {
        const table = await createTable();
        const store = new DynamoAlertStore(db, table);
        await putOld(table, "acme", storedAlert("1", "A", NOW));
        const next = looks(() => store.recordLastAlert("acme", "A", later));
        const source = { monitorChannels: async () => ((await next.shift()!()) ? [] : null) };
        const n = await seedLastAlerts(db, table, source, { ...fast, run: true });
        assert.deepEqual([next.length, n.finished, n.missing], [0, true, 1]);
        assert.deepEqual(await store.lastAlerts("acme"), new Map([["A", later]]));
        return [n.set, n.changed_meanwhile, n.deleted];
      };
      // Dated between the check and the write: nothing was written, so `set` does not count it.
      const live = await run((router) => [async () => (await router(), true)]);
      assert.deepEqual(live, [0, 1, 0]);
      // Gone at the second look, then created again and dated before the delete.
      const again = await run((router) => [async () => true, async () => (await router(), false)]);
      assert.deepEqual(again, [0, 0, 1]);
    });
  });

  describe("checkTarget", () => {
    it("takes the named alerts table, and says whether it expires alerts", async () => {
      const table = await createTable();
      assert.deepEqual(await checkTarget(client, { table, ...LOCAL }), { ttlOn: false });
      await ttlOn(table);
      assert.deepEqual(await checkTarget(client, { table, ...LOCAL }), { ttlOn: true });
    });

    it("refuses another account, another region, another name and another kind of table", async () => {
      const table = await createTable();
      const refuses = (t: Parameters<typeof checkTarget>[1], why: RegExp) =>
        assert.rejects(checkTarget(client, t), (e) => e instanceof BackfillRefused && why.test(e.message));
      await refuses({ table, ...LOCAL, account: "111111111111" }, /another account/);
      await refuses({ table, ...LOCAL, region: "us-east-1" }, /another region/);
      await refuses({ table: "lookout-staging-teams", ...LOCAL }, /not named/);
      const fake = `lookout-f${randomBytes(4).toString("hex")}-alerts`;
      const plans = tableDefinitions({ teams: "x", plans: fake, alerts: "x" }).find((d) => d.TableName === fake)!;
      await client.send(new CreateTableCommand(plans));
      await refuses({ table: fake, ...LOCAL }, /keys and index/);
    });
  });

  describe("the command", function () {
    this.timeout(30_000);
    const command = (script: string, args: string[]) =>
      promisify(execFile)(process.execPath, ["--import=tsx", `scripts/${script}.ts`, ...args], {
        env: { ...process.env, AWS_ACCESS_KEY_ID: "local", AWS_SECRET_ACCESS_KEY: "local", AWS_PROFILE: "" },
      }).then(
        (r) => ({ code: 0, ...r }),
        (e: { code: number; stdout: string; stderr: string }) => e,
      );

    it("prints counts and no customer content, and refuses to write before the table has its TTL", async () => {
      const table = await createTable();
      await putOld(table, "secret-team", storedAlert("1", "secret-monitor", Date.now(), { summary: "secret text" }));
      const target = ["--table", table, "--account", LOCAL.account, "--region", LOCAL.region];
      const dry = await command("backfill-alert-expiry", target);
      assert.equal(dry.code, 0, dry.stderr);
      const counts = JSON.parse(dry.stdout);
      assert.deepEqual([counts.mode, counts.table_ttl_on, counts.missing, counts.set], ["dry run", false, 1, 0]);

      const early = await command("backfill-alert-expiry", [...target, "--run"]);
      assert.equal(early.code, 1);
      assert.match(early.stderr, /deploy the TTL change first/);
      assert.equal((await items(table))[0].expires_at, undefined);

      await ttlOn(table);
      const run = await command("backfill-alert-expiry", [...target, "--run"]);
      assert.deepEqual([run.code, JSON.parse(run.stdout).set], [0, 1]);
      const wrong = await command("seed-last-alerts", [...target.with(3, "111111111111"), "--run"]);
      assert.equal(wrong.code, 1);
      assert.match(wrong.stderr, /another account/);
      assert.equal((await command("backfill-alert-expiry", ["--table", table])).code, 2);
      for (const r of [dry, early, run, wrong]) assert.doesNotMatch(r.stdout + r.stderr, /secret/);
    });

    it("refuses a rate that would not pace the writes", async () => {
      const target = ["--table", "lookout-x-alerts", "--account", LOCAL.account, "--region", LOCAL.region];
      const codes = await Promise.all(
        ["0", "-1", "201", "fast"].map(
          async (r) => (await command("backfill-alert-expiry", [...target, `--rate=${r}`])).code,
        ),
      );
      assert.deepEqual(codes, [2, 2, 2, 2]);
    });

    it("ends with exit code 1 when an alert has no readable time", async () => {
      const table = await createTable();
      await putOld(table, "acme", { ...storedAlert("1", "A", NOW), at: "soon" });
      const target = ["--table", table, "--account", LOCAL.account, "--region", LOCAL.region];
      const r = await command("backfill-alert-expiry", target);
      assert.deepEqual([r.code, JSON.parse(r.stdout).unreadable], [1, 1]);
    });

    it("seeds dates before the TTL is on, for the monitors the environment's own teams table holds", async () => {
      const table = await createTable();
      const teams = table.replace("-alerts", "-teams");
      const def = tableDefinitions({ teams, plans: "x", alerts: "x" }).find((d) => d.TableName === teams)!;
      await client.send(new CreateTableCommand(def));
      const store = new DynamoTeamStore(db, teams);
      const monitor = {
        name: "A",
        network: "ethereum_mainnet",
        address: "0x0000000000000000000000000000000000000001",
        events: ["event Upgraded(address indexed implementation)"],
        expression: null,
        severity: "HIGH" as const,
        channels: [],
        enabled: true,
      };
      for (const slug of ["acme", "removed"]) {
        await store.putTeam({ slug, name: slug, plan: "starter", limit: 10 });
        assert.ok((await store.applyMonitors(slug, 0, [monitor])).ok);
        await putOld(table, slug, storedAlert("1", "A", NOW));
      }
      await putOld(table, "acme", storedAlert("2", "deleted", NOW));
      await db.send(
        new UpdateCommand({
          TableName: teams,
          Key: { pk: "TEAM#removed", sk: "TEAM" },
          // The tombstone deleteTeam leaves.
          UpdateExpression: "SET deleted_at = :at, monitors = :none",
          ExpressionAttributeValues: { ":at": 1, ":none": "[]" },
        }),
      );
      const target = ["--table", table, "--account", LOCAL.account, "--region", LOCAL.region, "--run"];
      const r = await command("seed-last-alerts", target);
      assert.equal(r.code, 0, r.stderr);
      const { monitors, deleted, set, table_ttl_on } = JSON.parse(r.stdout);
      assert.deepEqual(
        { monitors, deleted, set, table_ttl_on },
        { monitors: 3, deleted: 2, set: 1, table_ttl_on: false },
      );
      const alerts = new DynamoAlertStore(db, table);
      assert.deepEqual([...(await alerts.lastAlerts("acme")).keys()], ["A"]);
      assert.equal((await alerts.lastAlerts("removed")).size, 0);
    });
  });
});
