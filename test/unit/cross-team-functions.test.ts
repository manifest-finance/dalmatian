// Function declarations shared across teams on one address (compiler/declarations.ts): a newcomer cannot
// evict another team's stored monitors. Plan and apply refuse it, the compiler keeps the live declaration if
// two applies race past that check, and the team whose monitor was left out sees it in `status`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SQSEvent } from "aws-lambda";
import { withTeamFunctions, type Monitor, type SharedFunctions } from "../../src/compiler/index.js";
import { createCompilerHandler, toTeamRules } from "../../src/compiler/lambda.js";
import { assertMatchesContract } from "../../src/contract/openapi.js";
import { silentLogger } from "../../src/log.js";
import { MemoryEngineStatusStore, MemoryRejectionStore } from "../../src/store/memory.js";
import { startTestServer, type TestServer } from "../support/server.js";

const NET = "ethereum_mainnet";
const SHARED = "0x1111111111111111111111111111111111111111";
const SWEEP = "function sweep(address token, address to)";
const SWEEP_RENAMED = "function sweep(address a, address b)";
const T = "/v1/teams/{team}";

const fn = (name: string, functions: string[], extra: Record<string, unknown> = {}) => ({
  name,
  network: NET,
  address: SHARED,
  functions,
  expression: null,
  severity: "HIGH",
  channels: [],
  enabled: true,
  ...extra,
});
const fns = (from: number, n: number) => Array.from({ length: n }, (_, i) => `function f${from + i}(uint256 x)`);

describe("function declarations shared across teams", () => {
  let mock: TestServer;
  beforeEach(async () => {
    mock = await startTestServer();
  });
  afterEach(async () => {
    await mock.close();
  });

  async function call(method: string, path: string, template: string, o: { body?: unknown; ifMatch?: string } = {}) {
    const res = await fetch(mock.url + path, {
      method,
      headers: {
        authorization: "Bearer test-token",
        ...(o.body ? { "content-type": "application/json" } : {}),
        ...(o.ifMatch === undefined ? {} : { "if-match": o.ifMatch }),
      },
      body: o.body ? JSON.stringify(o.body) : undefined,
    });
    const text = await res.text();
    const body = text ? JSON.parse(text) : undefined;
    assertMatchesContract(method, template, res.status, body);
    return { status: res.status, body };
  }
  // The test bearer is an acme member; tests that plan for globex add it there too.
  const plan = (monitors: unknown[], team = "acme") =>
    call("POST", `/v1/teams/${team}/plan`, `${T}/plan`, {
      body: { base_revision: mock.team(team).revision, monitors, lookback: "7d" },
    });
  const apply = (planId: string, monitors: unknown[], team = "acme") =>
    call("PUT", `/v1/teams/${team}/monitors`, `${T}/monitors`, {
      ifMatch: `"${mock.team(team).revision}"`,
      body: { plan_id: planId, monitors, prune: true },
    });
  const status = (team = "acme") => call("GET", `/v1/teams/${team}/status`, `${T}/status`);
  const joinGlobex = () => mock.team("globex").members.push("user:user_1");
  const refusal = (r: { status: number; body: any }) => {
    assert.equal(r.status, 422, JSON.stringify(r.body));
    assert.equal(r.body.error.code, "validation_failed");
    return r.body.error.details.errors as { monitor: string; field: string; message: string }[];
  };

  describe("plan and apply", () => {
    it("refuses a newcomer that declares another team's function with different parameter names", async () => {
      mock.seedMonitors("globex", [fn("Sweeps", [SWEEP])]);
      const errors = refusal(await plan([fn("Sweeps2", [SWEEP_RENAMED])]));
      assert.deepEqual(
        errors.map((e) => [e.monitor, e.field]),
        [["Sweeps2", "functions"]],
      );
      assert.match(errors[0].message, /sweep\(address,address\) on 0x1{40} \(ethereum_mainnet\)/);
      assert.match(errors[0].message, /already declared by another team with different parameter names/);
      // Says that another team declares it, never which team, monitor or names.
      assert.doesNotMatch(errors[0].message, /globex|Sweeps\b|token/);
      assert.equal(mock.team("acme").revision, 0);
    });

    it("accepts the same declaration another team already has, and the function on another address", async () => {
      mock.seedMonitors("globex", [fn("Sweeps", [SWEEP])]);
      assert.equal((await plan([fn("Same", [SWEEP])])).status, 200);
      const elsewhere = "0x2222222222222222222222222222222222222222";
      assert.equal((await plan([fn("Elsewhere", [SWEEP_RENAMED], { address: elsewhere })])).status, 200);
    });

    it("refuses at apply a conflict stored by another team after the plan", async () => {
      const mine = [fn("Sweeps2", [SWEEP_RENAMED])];
      const p = await plan(mine);
      assert.equal(p.status, 200);
      mock.seedMonitors("globex", [fn("Sweeps", [SWEEP])]);
      assert.deepEqual(
        refusal(await apply(p.body.plan_id, mine)).map((e) => e.monitor),
        ["Sweeps2"],
      );
      assert.equal(mock.team("acme").monitors.length, 0);
    });

    it("never refuses a declaration the team already has stored, even when another team now conflicts", async () => {
      // The state two concurrent applies can leave behind: both stored. The incumbent keeps editing freely.
      mock.seedMonitors("acme", [fn("Sweeps", [SWEEP])]);
      mock.seedMonitors("globex", [fn("Sweeps2", [SWEEP_RENAMED])]);
      const next = [
        fn("Sweeps", [SWEEP], { severity: "CRITICAL" }),
        { ...fn("Other", ["function pause()"]), address: "0x3333333333333333333333333333333333333333" },
      ];
      const p = await plan(next);
      assert.equal(p.status, 200, JSON.stringify(p.body));
      assert.equal((await apply(p.body.plan_id, next)).status, 200);
    });

    it("refuses a new function that takes an address past 64 across teams", async () => {
      mock.seedMonitors("globex", [fn("Calls", fns(0, 64))]);
      const errors = refusal(await plan([fn("One more", ["function g(uint256 x)"])]));
      assert.deepEqual(
        errors.map((e) => e.monitor),
        ["One more"],
      );
      assert.match(errors[0].message, /past 64 distinct functions across every team's monitors/);
      assert.doesNotMatch(errors[0].message, /globex|Calls/);
      // A function globex already declares adds nothing to the count.
      assert.equal((await plan([fn("Shared", ["function f3(uint256 x)"])])).status, 200);
    });

    it("counts the team's own new functions with every other team's toward the budget", async () => {
      mock.seedMonitors("globex", [fn("Calls", fns(0, 60))]);
      assert.equal((await plan([fn("Mine", fns(60, 4))])).status, 200);
      assert.deepEqual(
        refusal(await plan([fn("Mine", fns(60, 3)), fn("More", fns(63, 2))])).map((e) => e.monitor),
        ["Mine", "More"],
      );
    });

    it("reads only the index entries of addresses whose declarations the set changes, by key", async () => {
      mock.seedMonitors("acme", [fn("Sweeps", [SWEEP])]);
      const reads: string[][] = [];
      const read = mock.stores.teams.sharedFunctions.bind(mock.stores.teams);
      mock.stores.teams.sharedFunctions = async (keys) => (reads.push(keys.map((k) => k.address)), read(keys));
      // A rename or another severity changes no declaration: nothing is read.
      assert.equal((await plan([fn("Renamed", [SWEEP], { severity: "INFO" })])).status, 200);
      assert.deepEqual(reads, []);
      const other = "0x3333333333333333333333333333333333333333";
      assert.equal(
        (await plan([fn("Sweeps", [SWEEP]), fn("New", ["function pause()"], { address: other })])).status,
        200,
      );
      assert.deepEqual(reads, [[other]]);
    });

    it("refuses a set that changes declarations on more addresses than one apply can write", async () => {
      const addresses = (from: number, n: number) =>
        Array.from({ length: n }, (_, i) => `0x${(from + i).toString(16).padStart(40, "0")}`);
      const wide = (n: number) =>
        Array.from({ length: 5 }, (_, i) =>
          fn(`Wide ${i}`, ["function pause()"], {
            address: undefined,
            addresses: addresses(1 + i * 20, Math.min(20, Math.max(0, n - i * 20))),
          }),
        ).filter((m) => (m as unknown as { addresses: string[] }).addresses.length >= 2);
      assert.equal((await plan(wide(48))).status, 200);
      const r = await plan(wide(49));
      assert.equal(r.status, 422);
      assert.match(r.body.error.message, /on 49 addresses; one apply may change them on at most 48/);
    });

    it("refuses to grow an address's index entry past its byte bound, but lets it shrink", async () => {
      joinGlobex();
      // An entry near its bound: one declaration held by many teams with long names.
      const teams = Array.from({ length: 1100 }, (_, i) => `team-${String(i).padStart(4, "0")}-${"x".repeat(50)}`);
      mock.stores.teams.shared.set(`${NET} ${SHARED}`, {
        network: NET,
        address: SHARED,
        version: 1,
        declarations: { "sweep(address,address) token,to": { text: SWEEP, teams } },
      });
      const r = await plan([fn("Sweeps", [SWEEP])]);
      assert.equal(r.status, 422);
      assert.match(r.body.error.message, /would take more than the 65536 bytes one address can hold/);
      // A team already listed may still leave, which only shrinks the entry.
      mock.team("globex").monitors = [fn("Sweeps", [SWEEP])] as never;
      mock.stores.teams.shared.get(`${NET} ${SHARED}`)!.declarations["sweep(address,address) token,to"].teams = [
        ...teams,
        "globex",
      ];
      assert.equal((await plan([], "globex")).status, 200);
    });

    it("stores the canonical declaration in the index, not the padded text the team wrote", async () => {
      const padded = [fn("Sweeps", ["function sweep(address    token,   address to)"])];
      assert.equal((await apply((await plan(padded)).body.plan_id, padded)).status, 200);
      const [entry] = await mock.stores.teams.sharedFunctions([{ network: NET, address: SHARED }]);
      assert.deepEqual(entry.declarations, {
        "sweep(address,address) token,to": { text: "function sweep(address token, address to)", teams: ["acme"] },
      });
    });

    it("refuses a team's declarations past a quarter of an address's entry, however few", async () => {
      const long = (n: number) =>
        Array.from({ length: n }, (_, i) => `function f${i}(uint256 ${"p".repeat(486)}${String(i).padStart(2, "0")})`);
      // 16 functions, within the 16-function share, but long enough to pass the byte share.
      const r = await plan([fn("Long", long(16))]);
      assert.equal(r.status, 422, JSON.stringify(r.body));
      assert.match(r.body.error.message, /would take more than 16384 bytes, a quarter of what one address holds/);
      assert.equal((await plan([fn("Long", long(15))])).status, 200);
    });

    it("bounds an apply's index writes by their actual sizes, including entries shrinking from over the bound", async () => {
      const at = (i: number) => `0x${(0x100 + i).toString(16).padStart(40, "0")}`;
      const spread = (from: number) =>
        fn(`Spread ${from}`, ["function pause()"], {
          address: undefined,
          addresses: Array.from({ length: 20 }, (_, i) => at(from + i)),
        });
      mock.seedMonitors("acme", [spread(0), spread(20)]);
      // Entries stored before the bounds, each about 95 KB: over the 64 KiB bound, which a shrink may still write.
      const others = Array.from({ length: 1500 }, (_, i) => `team-${String(i).padStart(4, "0")}-${"x".repeat(50)}`);
      for (let i = 0; i < 40; i++) {
        mock.stores.teams.shared.set(`${NET} ${at(i)}`, {
          network: NET,
          address: at(i),
          version: 1,
          declarations: { "pause() ": { text: "function pause()", teams: [...others, "acme"] } },
        });
      }
      // Releasing all 40 writes about 3.8 MB of entries: more than one transaction holds.
      const all = await plan([]);
      assert.equal(all.status, 422, JSON.stringify(all.body));
      assert.match(
        all.body.error.message,
        /take \d+ bytes in the index across 40 addresses; one apply may write at most/,
      );
      // Half of them fits.
      assert.equal((await plan([spread(0)])).status, 200);
    });

    it("refuses a set that changes declarations until the index is built, and nothing else", async () => {
      mock.stores.teams.indexed = false;
      const r = await plan([fn("Sweeps", [SWEEP])]);
      assert.equal(r.status, 422);
      assert.match(r.body.error.message, /until the index of shared function declarations is built/);
      const events = [{ ...fn("Events", []), functions: undefined, events: ["event Paused(address account)"] }];
      assert.equal((await plan(events)).status, 200);
      // Apply refuses as well, writing nothing, even with a plan issued before the index was taken away.
      mock.stores.teams.indexed = true;
      const p = await plan([fn("Sweeps", [SWEEP])]);
      mock.stores.teams.indexed = false;
      assert.equal((await apply(p.body.plan_id, [fn("Sweeps", [SWEEP])])).status, 422);
      assert.equal(mock.team("acme").monitors.length, 0);
    });
  });

  describe("concurrent applies before the first publish", () => {
    /** Holds the first `n` index reads until all `n` have arrived, so the applies read the same entries. */
    function overlapReads(n: number) {
      const read = mock.stores.teams.sharedFunctions.bind(mock.stores.teams);
      let waiting: (() => void)[] = [];
      let held = 0;
      mock.stores.teams.sharedFunctions = async (keys) => {
        const entries = await read(keys);
        if (held < n) {
          held++;
          await new Promise<void>((go) => {
            waiting.push(go);
            if (waiting.length === n) {
              waiting.forEach((g) => g());
              waiting = [];
            }
          });
        }
        return entries;
      };
    }

    it("admits only the first of two conflicting declarations; the second is refused with the conflict", async () => {
      joinGlobex();
      const acme = [fn("Sweeps", [SWEEP])];
      const globex = [fn("Sweeps", [SWEEP_RENAMED])];
      const [pa, pg] = [await plan(acme), await plan(globex, "globex")];
      assert.equal(pa.status, 200);
      assert.equal(pg.status, 200);
      overlapReads(2);
      const results = await Promise.all([apply(pa.body.plan_id, acme), apply(pg.body.plan_id, globex, "globex")]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 422]);
      const loser = results.find((r) => r.status === 422)!;
      assert.match(refusal(loser)[0].message, /already declared by another team with different parameter names/);
      // Exactly one team stored a declaration, and the index holds only that one.
      const stored = ["acme", "globex"].filter((t) => mock.team(t).monitors.length);
      assert.equal(stored.length, 1);
      const [entry] = await mock.stores.teams.sharedFunctions([{ network: NET, address: SHARED }]);
      assert.deepEqual(
        Object.values(entry.declarations).map((d) => d.teams),
        [stored],
      );
    });

    it("admits only the applies that fit the address's budget together", async () => {
      joinGlobex();
      for (const [i, slug] of ["initech", "hooli", "umbrella"].entries()) {
        await mock.stores.teams.putTeam({ slug, name: slug, plan: "enterprise", limit: null });
        mock.seedMonitors(slug, [fn("Calls", fns(i * 16, 16))]);
      }
      // 48 functions stored; each set adds 10, which fits alone (58) but not together (68).
      const acme = [fn("Mine", fns(100, 10))];
      const globex = [fn("Theirs", fns(200, 10))];
      const [pa, pg] = [await plan(acme), await plan(globex, "globex")];
      assert.equal(pa.status, 200);
      assert.equal(pg.status, 200);
      overlapReads(2);
      const results = await Promise.all([apply(pa.body.plan_id, acme), apply(pg.body.plan_id, globex, "globex")]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 422]);
      assert.match(refusal(results.find((r) => r.status === 422)!)[0].message, /past 64 distinct functions/);
      const [entry] = await mock.stores.teams.sharedFunctions([{ network: NET, address: SHARED }]);
      assert.equal(Object.keys(entry.declarations).length, 58);
    });

    it("never reuses a version: a stale apply cannot overwrite an entry deleted and recreated since it read", async () => {
      const store = mock.stores.teams;
      const key = { network: NET, address: SHARED };
      const write = async (team: string, monitors: Monitor[], entries: SharedFunctions[]) =>
        store.applyMonitors(team, mock.team(team).revision, monitors, entries);
      const acme = [fn("Sweeps", [SWEEP])] as Monitor[];
      assert.ok((await write("acme", acme, withTeamFunctions(await store.sharedFunctions([key]), "acme", acme))).ok);
      // globex reads the entry at version 1 and stalls.
      const globex = [fn("Sweeps", [SWEEP_RENAMED])] as Monitor[];
      const stale = withTeamFunctions(await store.sharedFunctions([key]), "globex", globex);
      // acme deletes its monitor and creates it again.
      assert.ok((await write("acme", [], withTeamFunctions(await store.sharedFunctions([key]), "acme", []))).ok);
      assert.ok((await write("acme", acme, withTeamFunctions(await store.sharedFunctions([key]), "acme", acme))).ok);
      assert.deepEqual(await write("globex", globex, stale), { ok: false, reason: "contended" });
      const [entry] = await store.sharedFunctions([key]);
      assert.deepEqual(Object.keys(entry.declarations), ["sweep(address,address) token,to"]);
    });

    it("releases a declaration when the last monitor declaring it is deleted, and keeps it across a rename", async () => {
      joinGlobex();
      const acme = [fn("Sweeps", [SWEEP])];
      assert.equal((await apply((await plan(acme)).body.plan_id, acme)).status, 200);
      const renamed = [fn("Renamed", [SWEEP])];
      assert.equal((await apply((await plan(renamed)).body.plan_id, renamed)).status, 200);
      assert.equal(refusal(await plan([fn("Sweeps", [SWEEP_RENAMED])], "globex")).length, 1);
      assert.equal((await apply((await plan([])).body.plan_id, [])).status, 200);
      const [entry] = await mock.stores.teams.sharedFunctions([{ network: NET, address: SHARED }]);
      // Released, and kept as a tombstone at a version that only increases.
      assert.deepEqual([entry.version, entry.declarations], [2, {}]);
      assert.equal((await plan([fn("Sweeps", [SWEEP_RENAMED])], "globex")).status, 200);
    });
  });

  describe("only enabled monitors hold declarations", () => {
    it("a disabled incumbent neither blocks a newcomer nor is evicted, and enabling it again is checked", async () => {
      joinGlobex();
      mock.seedMonitors("globex", [fn("Sweeps", [SWEEP], { enabled: false })]);
      const mine = [fn("Sweeps2", [SWEEP_RENAMED])];
      const p = await plan(mine);
      assert.equal(p.status, 200, JSON.stringify(p.body));
      assert.equal((await apply(p.body.plan_id, mine)).status, 200);

      // The disabled monitor stays stored and reads as paused, not as left out.
      assert.equal(mock.team("globex").monitors.length, 1);
      assert.deepEqual(
        (await status("globex")).body.monitors.map((m: any) => [m.name, m.state]),
        [["Sweeps", "paused"]],
      );

      // Enabling it now would conflict with acme's enabled declaration, so it is refused like a new one.
      const errors = refusal(await plan([fn("Sweeps", [SWEEP])], "globex"));
      assert.deepEqual(
        errors.map((e) => e.monitor),
        ["Sweeps"],
      );
      assert.match(errors[0].message, /already declared by another team/);
    });

    it("a disabled monitor in the set is not checked, since it claims nothing", async () => {
      mock.seedMonitors("globex", [fn("Sweeps", [SWEEP])]);
      assert.equal((await plan([fn("Later", [SWEEP_RENAMED], { enabled: false })])).status, 200);
    });
  });

  describe("per-team cap on one address", () => {
    it("refuses a team's 17th function on one address while another team still fits", async () => {
      const sixteen = [fn("Sixteen", fns(0, 16))];
      const p = await plan(sixteen);
      assert.equal(p.status, 200, JSON.stringify(p.body));
      assert.equal((await apply(p.body.plan_id, sixteen)).status, 200);

      const errors = refusal(await plan([...sixteen, fn("Seventeenth", fns(16, 1))]));
      assert.deepEqual(
        errors.map((e) => [e.monitor, e.field]),
        [["Seventeenth", "functions"]],
      );
      assert.match(errors[0].message, /more than 16 distinct functions there; one team may hold at most 16 of the 64/);

      joinGlobex();
      assert.equal((await plan([fn("Theirs", fns(100, 16))], "globex")).status, 200);
      // A function another team declares still counts toward a team's own cap once it declares it too.
      assert.equal(refusal(await plan([fn("Theirs", [...fns(100, 16), ...fns(0, 1)])], "globex")).length, 1);
    });
  });

  describe("status", () => {
    it("reports a monitor the compiler left out as not running, with the reason", async () => {
      mock.seedMonitors("acme", [fn("Sweeps", [SWEEP]), fn("Fine", ["function pause()"])]);
      await mock.stores.compileStatus.replace(
        NET,
        new Map([["acme", { version: "v7", revision: 1, errors: [{ monitor: "Sweeps", reason: "left out: why" }] }]]),
      );
      const r = await status();
      assert.equal(r.status, 200);
      assert.deepEqual(
        r.body.monitors.map((m: any) => [m.name, m.state, m.reason]),
        [
          ["Sweeps", "not_running", "left out: why"],
          ["Fine", "active", undefined],
        ],
      );
    });

    it("reports every left-out monitor as not running when the stored record caps its errors", async () => {
      const names = Array.from({ length: 205 }, (_, i) => `M${String(i).padStart(3, "0")}`);
      mock.seedMonitors("acme", [...names.map((n) => fn(n, [SWEEP])), fn("Fine", ["function pause()"])]);
      const errors = names.map((monitor) => ({ monitor, reason: `left out: ${monitor}` }));
      await mock.stores.compileStatus.replace(NET, new Map([["acme", { version: "v2", revision: 1, errors }]]));
      const byName = new Map<string, any>((await status()).body.monitors.map((m: any) => [m.name, m]));
      assert.deepEqual([byName.get("M000").state, byName.get("M000").reason], ["not_running", "left out: M000"]);
      // Past the 200 errors kept: still not running, with the generic reason.
      assert.equal(byName.get("M204").state, "not_running");
      assert.match(byName.get("M204").reason, /left this monitor out of the engine snapshot/);
      assert.equal(byName.get("Fine").state, "active");
    });

    it("keeps a team-level error that the cap drops", async () => {
      mock.seedMonitors("acme", [fn("A", [SWEEP])]);
      const errors = [
        ...Array.from({ length: 200 }, (_, i) => ({ monitor: `Gone ${i}`, reason: "x" })),
        { monitor: null, reason: "team" },
      ];
      await mock.stores.compileStatus.replace(NET, new Map([["acme", { version: "v2", revision: 1, errors }]]));
      assert.equal((await status()).body.monitors[0].state, "not_running");
    });

    it("applies a team-level error to every monitor, and keeps disabled monitors paused", async () => {
      mock.seedMonitors("acme", [fn("A", [SWEEP]), fn("B", [SWEEP], { enabled: false })]);
      await mock.stores.compileStatus.replace(
        NET,
        new Map([["acme", { version: "v1", revision: 1, errors: [{ monitor: null, reason: "team" }] }]]),
      );
      assert.deepEqual(
        (await status()).body.monitors.map((m: any) => [m.name, m.state, m.reason]),
        [
          ["A", "not_running", "team"],
          ["B", "paused", undefined],
        ],
      );
    });

    it("ignores errors recorded for an older revision, which the compiler has not seen the fix for yet", async () => {
      mock.seedMonitors("acme", [fn("Sweeps", [SWEEP])]);
      await mock.stores.compileStatus.replace(
        NET,
        new Map([["acme", { version: "v1", revision: 1, errors: [{ monitor: "Sweeps", reason: "x" }] }]]),
      );
      mock.seedMonitors("acme", [fn("Sweeps", [SWEEP])]);
      const [m] = (await status()).body.monitors;
      assert.deepEqual([m.state, m.reason], ["pending", "revision 2 is not compiled yet"]);
    });

    it("shows the newcomer, not the incumbent, as not running after a raced conflict reaches the compiler", async () => {
      const dir = join(mkdtempSync(join(tmpdir(), "lookout-cross-team-")), NET);
      try {
        const compiler = createCompilerHandler({
          source: {
            teamRules: async () =>
              [...mock.stores.teams.teams.values()].map((t) =>
                toTeamRules({ slug: t.slug, revision: t.revision, monitors: JSON.stringify(t.monitors) }),
              ),
          },
          snapshotDir: dir,
          engineStatus: new MemoryEngineStatusStore(),
          rejections: new MemoryRejectionStore(),
          network: NET,
          statuses: mock.stores.compileStatus,
          logger: silentLogger,
        });
        const run = () =>
          compiler({ Records: [{ messageId: "m", body: JSON.stringify(applyMessage) }] } as unknown as SQSEvent);
        const applyMessage = { schema: "lookout.apply.v1", team: "acme", revision: 1, network: NET };

        // globex is live first; acme's conflicting monitor arrives as if its apply raced globex's.
        mock.seedMonitors("globex", [fn("Sweeps", [SWEEP])]);
        await run();
        mock.seedMonitors("acme", [fn("Sweeps2", [SWEEP_RENAMED]), fn("Fine", ["function pause()"])]);
        await run();

        assert.deepEqual((await mock.stores.compileStatus.get("globex", NET))?.errors, []);
        const r = await status();
        assert.deepEqual(
          r.body.monitors.map((m: any) => [m.name, m.state]),
          [
            ["Sweeps2", "not_running"],
            ["Fine", "active"],
          ],
        );
        assert.match(r.body.monitors[0].reason, /already live with different parameter names/);
        assert.doesNotMatch(r.body.monitors[0].reason, /globex|token/);
      } finally {
        rmSync(join(dir, ".."), { recursive: true, force: true });
      }
    });
  });
});
