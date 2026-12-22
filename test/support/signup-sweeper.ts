// The hourly sweep of unclaimed teams past delete_at or never used (src/signup/sweeper.ts); run against the memory stores and
// DynamoDB Local. The sign-up counters are store-wide, so each test needs stores of its own.
import assert from "node:assert/strict";
import { hashSecret, newToken, tokenPrincipal, type TokenRecord } from "../../src/domain/tokens.js";
import type { Monitor } from "../../src/domain/types.js";
import { newUnclaimedTeam, UNUSED_MS } from "../../src/domain/unclaimed.js";
import { silentLogger, type Logger } from "../../src/log.js";
import { sharedFunctionWrites } from "../../src/shared-functions.js";
import { createSignupSweeper, SWEEP_GRACE_MS } from "../../src/signup/sweeper.js";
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
  const sweep = () => createSignupSweeper({ teams: stores.teams, tokens: stores.tokens, logger, now: () => at })();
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
    assert.deepEqual(await sweep(), { removed: 1, failed: 0 });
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
    assert.deepEqual(await sweep(), { removed: 0, failed: 0 });
    // Past delete_at but inside the grace: a claim that read its clock just before delete_at may still be committing.
    at = due(early.team) - 1;
    assert.deepEqual(await sweep(), { removed: 0, failed: 0 });
    at = due(early.team);
    assert.deepEqual(await sweep(), { removed: 1, failed: 0 });
    assert.equal((await stores.tokens.getToken(claimed.token.id)) !== null, true, "the claimed team's token stays");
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
    assert.deepEqual(await sweep(), { removed: 1, failed: 0 });
  });

  it("leaves a team whose removal conflicts in place, counts it as failed, and removes it next time", async () => {
    const { team } = await signedUp(at);
    at = due(team);
    failOnce("removeUnclaimedTeam", "conflict");
    await assert.rejects(sweep(), /1 team\(s\) failed/);
    assert.equal((await stores.teams.dueUnclaimed(at, 5)).length, 1);
    assert.deepEqual(await sweep(), { removed: 1, failed: 0 });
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

  it("counts a team as removed only after its tokens are revoked", async () => {
    const a = await signedUp(at);
    at = due(a.team);
    const store = stores.tokens as any;
    store.revokeToken = async () => {
      throw new Error("boom");
    };
    const rejected = sweep();
    await assert.rejects(rejected, /1 team\(s\) failed, 0 removed/);
    assert.equal((await stores.teams.dueUnclaimed(at, 5)).length, 0, "the team itself is gone");
    assert.equal(await stores.tokens.getToken(a.token.id), null, "its token does not authenticate");
  });

  it("resolves with the counts when nothing failed", async () => {
    const a = await signedUp(at);
    at = due(a.team);
    assert.deepEqual(await sweep(), { removed: 1, failed: 0 });
  });

  it("removes a team that never applied a monitor 24 hours after sign-up, with its token, and frees its slot", async () => {
    const created = at;
    const { team, token } = await signedUp(created);
    at = created + UNUSED_MS + SWEEP_GRACE_MS - 1;
    assert.deepEqual(await sweep(), { removed: 0, failed: 0 });
    at = created + UNUSED_MS + SWEEP_GRACE_MS;
    assert.deepEqual(await sweep(), { removed: 1, failed: 0 });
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
    assert.deepEqual(await sweep(), { removed: 0, failed: 0 });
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
    assert.deepEqual(await sweep(), { removed: 0, failed: 0 });
    assert.deepEqual(logs, []);
    const a = await stores.teams.getTeam(applied.team.slug, [tokenPrincipal(applied.token.id)]);
    assert.deepEqual(a && [a.revision, a.monitors.length], [1, 1]);
    assert.equal((await stores.teams.getTeam(claimed.team.slug, ["user:p1"]))?.plan, "personal");
    assert.notEqual(await stores.tokens.getToken(applied.token.id), null);
  });
}
