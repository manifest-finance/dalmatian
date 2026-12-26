// The hourly sweep of unclaimed teams past delete_at or never used (src/signup/sweeper.ts); run against the memory stores and
// DynamoDB Local. The sign-up counters are store-wide, so each test needs stores of its own.
import assert from "node:assert/strict";
import { hashSecret, newToken, tokenPrincipal, type TokenRecord } from "../../src/domain/tokens.js";
import type { Alert, Monitor } from "../../src/domain/types.js";
import { newUnclaimedTeam, UNUSED_MS } from "../../src/domain/unclaimed.js";
import { silentLogger, type Logger } from "../../src/log.js";
import { sharedFunctionWrites } from "../../src/shared-functions.js";
import { createSignupSweeper, STOP_BEFORE_MS, SWEEP_GRACE_MS } from "../../src/signup/sweeper.js";
import type { Stores } from "../../src/store/types.js";

const SHARED = "0x1111111111111111111111111111111111111111";
const monitor = (name: string, functions: string[] = []): Monitor => ({
  name,
  network: "ethereum_mainnet",
  address: SHARED,
  functions,
  expression: null,
  severity: "HIGH",
  channels: [],
  enabled: true,
});
const SWEEP = "function sweep(address token, address to)";

/**
 * `teamItem` reads a team's stored item, for a store that keeps a tombstone (DynamoDB); the memory store removes the
 * team outright, which the compiler reads the same way: no team, no error.
 */
export function signupSweeperTests(
  make: () => Promise<Stores> | Stores,
  teamItem?: (slug: string) => Promise<Record<string, unknown> | undefined>,
) {
  let stores: Stores;
  let at: number;
  let logs: { msg: string; fields?: Record<string, unknown> }[];
  const logger: Logger = {
    ...silentLogger,
    error: (msg, fields) => logs.push({ msg, fields }),
  };
  const sweep = (remainingMs?: () => number) =>
    createSignupSweeper({ teams: stores.teams, tokens: stores.tokens, alerts: stores.alerts, logger, now: () => at })(
      remainingMs,
    );
  const limits = () => ({ ipKey: `ip-${Math.random()}`, ipMax: 5, ipTtl: 1, cap: 1000 });
  /** The first moment the sweep takes the team. */
  const due = (team: { deleteAt: number }) => team.deleteAt + SWEEP_GRACE_MS;

  /** An unclaimed team created at `created`, with its token and `monitors` stored through the apply path. */
  async function signedUp(created: number, monitors: Monitor[] = []) {
    const team = newUnclaimedTeam(created);
    const { id, secret } = newToken();
    const token: TokenRecord = {
      id,
      team: team.slug,
      name: "signup",
      secretHash: hashSecret(secret),
      createdBy: "signup",
      createdAt: created,
      expiresAt: created + 90 * 86_400_000,
      revokedAt: null,
    };
    assert.equal(await stores.teams.createUnclaimedTeam(team, token, limits()), "created");
    if (monitors.length) {
      const shared = await sharedFunctionWrites(
        stores.teams,
        { slug: team.slug, name: "", plan: "unclaimed", limit: 3, revision: 0, monitors: [], channels: [] },
        monitors,
      );
      assert.equal((await stores.teams.applyMonitors(team.slug, 0, monitors, shared)).ok, true);
    }
    return { team, token };
  }

  beforeEach(async () => {
    stores = await make();
    at = 1_000_000;
    logs = [];
  });

  it("removes an expired team with monitors, its tokens and its shared declarations, and frees its slot", async () => {
    const other = { slug: "other", name: "Other", plan: "personal", limit: 10 };
    assert.equal(await stores.teams.createTeam(other, "p_other", "p_other", 10, at), "created");
    const o = await stores.teams.getTeam("other", ["p_other"]);
    const otherMonitors = [monitor("o", [SWEEP])];
    const otherShared = await sharedFunctionWrites(stores.teams, o!, otherMonitors);
    assert.equal((await stores.teams.applyMonitors("other", o!.revision, otherMonitors, otherShared)).ok, true);

    const { team, token } = await signedUp(at, [monitor("a", [SWEEP]), monitor("b"), monitor("c")]);
    const entry = async () =>
      (await stores.teams.sharedFunctions([{ network: "ethereum_mainnet", address: SHARED }]))[0];
    assert.deepEqual(
      Object.values((await entry()).declarations)[0]
        .teams.slice()
        .sort(),
      [team.slug, "other"].sort(),
    );

    at = due(team);
    assert.deepEqual(await sweep(), { removed: 1, failed: 0, unfinished: 0 });
    assert.equal(await stores.teams.teamExists(team.slug), true, "a tombstone keeps the slug taken");
    assert.equal(await stores.teams.getTeam(team.slug, [tokenPrincipal(token.id)]), null);
    assert.equal(await stores.tokens.getToken(token.id), null);
    assert.deepEqual(
      Object.values((await entry()).declarations).map((d) => d.teams),
      [["other"]],
    );
    if (teamItem) {
      const item = await teamItem(team.slug);
      assert.equal(typeof item?.deleted_at, "number", "a tombstone");
      assert.deepEqual([item && "claim_by" in item, item && "delete_at" in item], [false, false]);
    }
    const again = newUnclaimedTeam(at);
    const t2 = { ...token, id: newToken().id, team: again.slug };
    assert.equal(await stores.teams.createUnclaimedTeam(again, t2, { ...limits(), cap: 1 }), "created");
  });

  it("leaves a team before delete_at, a claimed team and a personal team alone", async () => {
    const early = await signedUp(at, [monitor("a")]);
    const claimed = await signedUp(at);
    assert.equal(
      await stores.teams.claimTeam(claimed.team.slug, claimed.token.id, "p1", { plan: "personal", limit: 10 }, 10, at),
      "claimed",
    );
    assert.equal(
      await stores.teams.createTeam({ slug: "pers", name: "P", plan: "personal", limit: 10 }, "p2", "p2", 10, at),
      "created",
    );
    at = early.team.deleteAt - 1; // past claim_by, before delete_at
    assert.deepEqual(await sweep(), { removed: 0, failed: 0, unfinished: 0 });
    // Past delete_at but inside the grace: a claim that read its clock just before delete_at may still be committing.
    at = due(early.team) - 1;
    assert.deepEqual(await sweep(), { removed: 0, failed: 0, unfinished: 0 });
    at = due(early.team);
    assert.deepEqual(await sweep(), { removed: 1, failed: 0, unfinished: 0 });
    assert.equal((await stores.teams.getTeam(claimed.team.slug, ["user:p1"]))?.plan, "personal");
    assert.equal((await stores.teams.getTeam("pers", ["p2"]))?.plan, "personal");
  });

  /** Makes the next call of a store method answer `fail` instead of running, then restores it. */
  function failOnce<K extends "applyMonitors" | "removeUnclaimedTeam">(method: K, fail: unknown) {
    const store = stores.teams as any;
    const original = store[method];
    store[method] = async () => {
      store[method] = original;
      return fail;
    };
  }

  it("leaves a team whose apply is contended in place, counts it as failed, and removes it next time", async () => {
    const { team } = await signedUp(at, [monitor("a")]);
    at = due(team);
    failOnce("applyMonitors", { ok: false, reason: "contended" });
    await assert.rejects(sweep(), /1 team\(s\) failed/);
    assert.equal((await stores.teams.dueUnclaimed(at, 5)).length, 1);
    assert.ok(logs.some((l) => JSON.stringify(l.fields).includes(team.slug)));
    assert.deepEqual(await sweep(), { removed: 1, failed: 0, unfinished: 0 });
  });

  it("leaves a team whose removal conflicts in place, counts it as failed, and removes it next time", async () => {
    const { team } = await signedUp(at);
    at = due(team);
    failOnce("removeUnclaimedTeam", "conflict");
    await assert.rejects(sweep(), /1 team\(s\) failed/);
    assert.equal((await stores.teams.dueUnclaimed(at, 5)).length, 1);
    assert.deepEqual(await sweep(), { removed: 1, failed: 0, unfinished: 0 });
  });

  it("carries on with the other teams when one throws", async () => {
    const a = await signedUp(at, [monitor("a")]);
    const b = await signedUp(at);
    at = due(a.team);
    const store = stores.teams as any;
    const original = store.applyMonitors;
    store.applyMonitors = async (slug: string, ...rest: unknown[]) => {
      if (slug === a.team.slug) throw new Error("boom");
      return original.call(stores.teams, slug, ...rest);
    };
    await assert.rejects(sweep(), /1 team\(s\) failed, 1 removed/);
    assert.deepEqual(
      (await stores.teams.dueUnclaimed(at, 5)).map((t) => t.slug),
      [a.team.slug],
    );
    assert.equal(await stores.teams.teamExists(b.team.slug), true);
  });

  // --- What a removed team still holds: its alert history, the dates of its latest alerts, its tokens ---

  const DAY = 86_400_000;
  const alert = (id: string, when: number, summary = "s"): Alert => ({
    id,
    monitor: "a",
    severity: "HIGH",
    at: new Date(when).toISOString(),
    network: "ethereum_mainnet",
    tx_hash: "0x" + "a".repeat(64),
    summary,
  });
  /** One recent alert, one past the 90 days, and the date of a monitor's latest alert. */
  async function alerted(slug: string) {
    await stores.alerts.record(slug, alert("new", at - DAY));
    await stores.alerts.record(slug, alert("old", at - 120 * DAY));
    await stores.alerts.recordLastAlert(slug, "a", new Date(at - DAY).toISOString());
  }
  /** What is left of a team's alerts and dates; reading it deletes it. */
  const left = (slug: string) => stores.alerts.deleteAll(slug);
  const marked = async () => (await stores.teams.pendingRemovals()).map((p) => p.slug).sort();

  it("deletes a removed team's whole alert history and its dates, and no other team's", async () => {
    at = Date.parse("2026-12-23T12:00:00Z");
    const { team } = await signedUp(at, [monitor("a")]);
    const kept = await signedUp(at + DAY, [monitor("a")]);
    at = due(team);
    await alerted(team.slug);
    await alerted(kept.team.slug);
    assert.deepEqual(await sweep(), { removed: 1, failed: 0, unfinished: 0 });
    assert.equal(await left(team.slug), 0);
    assert.equal(await left(kept.team.slug), 3);
  });

  it("deletes alerts stored during the removal, and those the router stores just after it", async () => {
    at = Date.parse("2026-12-23T12:00:00Z");
    const { team } = await signedUp(at, [monitor("a")]);
    at = due(team);
    const store = stores.teams as any;
    const remove = store.removeUnclaimedTeam;
    store.removeUnclaimedTeam = async (...args: unknown[]) => {
      await alerted(team.slug);
      return remove.apply(stores.teams, args);
    };
    assert.deepEqual(await sweep(), { removed: 1, failed: 0, unfinished: 0 });
    // The router looked the team up before the tombstone and stores the alert and its date now.
    await alerted(team.slug);
    at += SWEEP_GRACE_MS - 1;
    await sweep();
    assert.deepEqual(await marked(), [team.slug], "too soon to be the last look");
    await alerted(team.slug);
    at += 1;
    assert.deepEqual(await sweep(), { removed: 0, failed: 0, unfinished: 0 });
    assert.equal(await left(team.slug), 0);
    assert.deepEqual(await marked(), []);
  });

  for (const [name, broken, method] of [
    ["alerts", () => stores.alerts, "deleteAll"],
    ["tokens", () => stores.tokens, "revokeToken"],
  ] as [string, () => any, string][]) {
    it(`finishes a removed team in the next sweep when deleting its ${name} fails, and carries on with the others`, async () => {
      at = Date.parse("2026-12-23T12:00:00Z");
      const a = await signedUp(at, [monitor("a")]);
      const b = await signedUp(at);
      at = due(a.team);
      await alerted(a.team.slug);
      await alerted(b.team.slug);
      const store = broken();
      const original = store[method];
      store[method] = async (slug: string, ...rest: unknown[]) => {
        if (slug === a.team.slug) throw new Error("boom");
        return original.call(store, slug, ...rest);
      };
      await assert.rejects(sweep(), /1 team\(s\) failed, 2 removed/);
      store[method] = original;
      assert.ok(logs.some((l) => JSON.stringify(l.fields).includes(a.team.slug)));
      assert.equal((await stores.teams.dueUnclaimed(at, 5)).length, 0, "the teams themselves are gone");
      assert.equal(await stores.tokens.getToken(a.token.id), null, "its token does not authenticate");
      assert.equal(await left(b.team.slug), 0);
      at += 3_600_000;
      assert.deepEqual(await sweep(), { removed: 0, failed: 0, unfinished: 0 });
      assert.equal(await left(a.team.slug), 0);
      assert.deepEqual(await stores.tokens.listTokens(a.team.slug), []);
      assert.deepEqual(await marked(), []);
    });
  }

  it("stops before its time runs out on a large history, fails nothing, and goes on in the next sweep", async () => {
    at = Date.parse("2026-12-23T12:00:00Z");
    const teams = [await signedUp(at, [monitor("a")]), await signedUp(at)].map((x) => x.team.slug).sort();
    at += 31 * DAY;
    for (const slug of teams) {
      // 100 KB each, so the history is more than one 1 MB page.
      for (let i = 0; i < 12; i++) await stores.alerts.record(slug, alert(`${i}`, at - i * 1000, "x".repeat(100_000)));
    }
    // Time enough when the first team is taken up, not any more after its first page.
    let asked = 0;
    const remaining = () => (asked++ ? STOP_BEFORE_MS - 1 : STOP_BEFORE_MS);
    assert.deepEqual(await sweep(remaining), { removed: 2, failed: 0, unfinished: 2 });
    assert.equal(asked >= 2, true);
    assert.deepEqual(await marked(), teams);
    assert.ok(
      (await stores.alerts.list(teams[0], { limit: 20, now: at })).length +
        (await stores.alerts.list(teams[1], { limit: 20, now: at })).length >=
        12,
    );
    // Out of time again, now long after the tombstones: both teams stay on the list.
    at += 3_600_000;
    asked = 0;
    assert.deepEqual(await sweep(remaining), { removed: 0, failed: 0, unfinished: 2 });
    assert.deepEqual(await marked(), teams);
    at += 3_600_000;
    assert.deepEqual(await sweep(() => STOP_BEFORE_MS), { removed: 0, failed: 0, unfinished: 0 });
    for (const slug of teams) assert.equal(await left(slug), 0);
    assert.deepEqual(await marked(), []);
  });

  it("keeps the alerts of a team that stays, and does not take up a team its owner deleted", async () => {
    at = Date.parse("2026-12-23T12:00:00Z");
    const applied = await signedUp(at);
    const own = { slug: `own-${Math.random().toString(36).slice(2)}`, name: "Own", plan: "personal", limit: 10 };
    assert.equal(await stores.teams.createTeam(own, "user:p", "p", 10, at), "created");
    await alerted(own.slug);
    const by = { user: "user:p", principals: ["user:p"] };
    assert.equal(await stores.teams.deleteTeam(own.slug, 0, 0, by), "deleted");
    at += UNUSED_MS + SWEEP_GRACE_MS;
    const store = stores.teams as any;
    const list = store.dueUnclaimed;
    store.dueUnclaimed = async (...args: unknown[]) => {
      const due = await list.apply(stores.teams, args);
      assert.equal((await stores.teams.applyMonitors(applied.team.slug, 0, [monitor("a")])).ok, true);
      await alerted(applied.team.slug);
      return due;
    };
    assert.deepEqual(await sweep(), { removed: 0, failed: 0, unfinished: 0 });
    assert.equal(await left(applied.team.slug), 3);
    assert.equal(await left(own.slug), 3);
  });

  it("resolves with the counts when nothing failed", async () => {
    const a = await signedUp(at);
    at = due(a.team);
    assert.deepEqual(await sweep(), { removed: 1, failed: 0, unfinished: 0 });
  });

  it("removes a team that never applied a monitor 24 hours after sign-up, with its token, and frees its slot", async () => {
    const created = at;
    const { team, token } = await signedUp(created);
    at = created + UNUSED_MS + SWEEP_GRACE_MS - 1;
    assert.deepEqual(await sweep(), { removed: 0, failed: 0, unfinished: 0 });
    at = created + UNUSED_MS + SWEEP_GRACE_MS;
    assert.deepEqual(await sweep(), { removed: 1, failed: 0, unfinished: 0 });
    assert.equal(await stores.teams.getTeam(team.slug, [tokenPrincipal(token.id)]), null);
    assert.equal(await stores.tokens.getToken(token.id), null);
    const again = newUnclaimedTeam(at);
    const t2 = { ...token, id: newToken().id, team: again.slug };
    assert.equal(await stores.teams.createUnclaimedTeam(again, t2, { ...limits(), cap: 1 }), "created");
  });

  it("keeps a team that applied a monitor, even one whose monitors are removed since, until delete_at", async () => {
    const { team, token } = await signedUp(at, [monitor("a")]);
    assert.equal((await stores.teams.applyMonitors(team.slug, 1, [])).ok, true);
    at = team.deleteAt - 1;
    assert.deepEqual(await sweep(), { removed: 0, failed: 0, unfinished: 0 });
    assert.equal((await stores.teams.getTeam(team.slug, [tokenPrincipal(token.id)]))?.revision, 2);
  });

  it("keeps a team that applies or is claimed between the listing and the removal, and counts no failure", async () => {
    const applied = await signedUp(at);
    const claimed = await signedUp(at);
    at += UNUSED_MS + SWEEP_GRACE_MS;
    const store = stores.teams as any;
    const list = store.dueUnclaimed;
    store.dueUnclaimed = async (...args: unknown[]) => {
      const due = await list.apply(stores.teams, args);
      assert.equal(due.length, 2);
      assert.equal((await stores.teams.applyMonitors(applied.team.slug, 0, [monitor("a")])).ok, true);
      const to = { plan: "personal", limit: 10 };
      assert.equal(await stores.teams.claimTeam(claimed.team.slug, claimed.token.id, "p1", to, 10, at), "claimed");
      return due;
    };
    assert.deepEqual(await sweep(), { removed: 0, failed: 0, unfinished: 0 });
    assert.deepEqual(logs, []);
    const a = await stores.teams.getTeam(applied.team.slug, [tokenPrincipal(applied.token.id)]);
    assert.deepEqual(a && [a.revision, a.monitors.length], [1, 1]);
    assert.equal((await stores.teams.getTeam(claimed.team.slug, ["user:p1"]))?.plan, "personal");
    assert.notEqual(await stores.tokens.getToken(applied.token.id), null);
  });
}
