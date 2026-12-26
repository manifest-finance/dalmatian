// What every team store must do for unclaimed teams (opened without a login, claimed later by a person); run against
// the memory store and DynamoDB Local. The sign-up counters are store-wide, so each test needs stores of its own.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { userPrincipal } from "../../src/auth/verifier.js";
import { hashSecret, newToken, tokenPrincipal, type TokenRecord } from "../../src/domain/tokens.js";
import type { Monitor } from "../../src/domain/types.js";
import { newUnclaimedTeam, UNUSED_MS } from "../../src/domain/unclaimed.js";
import type { Stores } from "../../src/store/types.js";

const DAY = 24 * 3600_000;
const rand = () => randomBytes(4).toString("hex");
const PERSONAL = { plan: "personal", limit: 10 };
const A: Monitor = {
  name: "A",
  network: "ethereum_mainnet",
  address: "0x0000000000000000000000000000000000000001",
  events: ["event Upgraded(address indexed implementation)"],
  expression: null,
  severity: "HIGH",
  channels: [],
  enabled: true,
};

export function unclaimedTeamStoreTests(stores: () => Stores) {
  // The real clock: DynamoDB Local is not told about a fake one, and nothing here waits on expiry by TTL.
  const now = Date.now();
  const teams = () => stores().teams;
  const tokens = () => stores().tokens;
  const limits = (extra: Partial<{ ipKey: string; ipMax: number; cap: number }> = {}) => ({
    ipKey: `ip-${rand()}`,
    ipMax: 5,
    ipTtl: Math.floor(now / 1000) + 7200,
    cap: 1000,
    ...extra,
  });
  const token = (team: string, extra: Partial<TokenRecord> = {}): TokenRecord => {
    const { id, secret } = newToken();
    return {
      id,
      team,
      name: "signup",
      secretHash: hashSecret(secret),
      createdBy: "signup",
      createdAt: now,
      expiresAt: now + 90 * DAY,
      revokedAt: null,
      ...extra,
    };
  };
  /** A sign-up's team and token, not yet written. */
  const signup = (at = now) => {
    const team = newUnclaimedTeam(at);
    return { team, token: token(team.slug) };
  };
  async function signedUp(at = now) {
    const s = signup(at);
    assert.equal(await teams().createUnclaimedTeam(s.team, s.token, limits()), "created");
    return s;
  }
  const person = () => `p_${rand()}`;
  /** The team's plan and limit, read without a member principal. */
  const planOf = async (slug: string) => (await stores().billing.syncState(slug)).team;
  const billingVersion = async (slug: string) => (await stores().billing.get(slug)).version;
  const otherTeam = () => ({ slug: `tm-${rand()}`, name: "Team", plan: "personal", limit: 10 });

  it("creates an unclaimed team with its token, which reads it with claim_by and delete_at", async () => {
    const { team, token } = await signedUp();
    const expected = {
      slug: team.slug,
      name: "Unclaimed",
      plan: "unclaimed",
      limit: 3,
      revision: 0,
      monitors: [],
      channels: [],
      claimBy: team.claimBy,
      deleteAt: team.deleteAt,
    };
    assert.deepEqual(await teams().getTeam(team.slug, [tokenPrincipal(token.id)]), expected);
    assert.deepEqual(await teams().listTeams([tokenPrincipal(token.id)]), [expected]);
    assert.deepEqual(await tokens().getToken(token.id), token);
    assert.deepEqual(await teams().members(team.slug), []);
  });

  it("allows five sign-ups in one IP window; the sixth writes no team and no token", async () => {
    const window = limits();
    for (let i = 0; i < 5; i++) {
      const s = signup();
      assert.equal(await teams().createUnclaimedTeam(s.team, s.token, window), "created");
    }
    const sixth = signup();
    assert.equal(await teams().createUnclaimedTeam(sixth.team, sixth.token, window), "ip_limit");
    assert.equal(await teams().teamExists(sixth.team.slug), false);
    assert.equal(await tokens().getToken(sixth.token.id), null);
    assert.equal(await teams().createUnclaimedTeam(sixth.team, sixth.token, limits()), "created", "another window");
  });

  it("refuses a sign-up at the cap, writing nothing, and answers ip_limit when both limits refuse", async () => {
    const first = limits({ cap: 2 });
    for (const l of [first, limits({ cap: 2 })]) {
      const s = signup();
      assert.equal(await teams().createUnclaimedTeam(s.team, s.token, l), "created");
    }
    const third = signup();
    assert.equal(await teams().createUnclaimedTeam(third.team, third.token, limits({ cap: 2 })), "cap");
    assert.equal(await teams().teamExists(third.team.slug), false);
    assert.equal(await tokens().getToken(third.token.id), null);
    assert.equal(await teams().createUnclaimedTeam(third.team, third.token, { ...first, ipMax: 1 }), "ip_limit");
  });

  it("claims a team for a person: owner, personal plan, no expiry, a freed slot and a new billing base", async () => {
    const { team, token } = await signedUp();
    const other = signup();
    assert.equal(await teams().createUnclaimedTeam(other.team, other.token, limits({ cap: 1 })), "cap");
    const before = await billingVersion(team.slug);
    assert.equal(await teams().claimTeam(team.slug, token.id, "p1", PERSONAL, 10, now + 1), "claimed");
    assert.deepEqual(await teams().members(team.slug), [
      { principal: "user:p1", role: "owner", label: null, addedAt: now + 1 },
    ]);
    const t = await teams().getTeam(team.slug, ["user:p1"]);
    assert.deepEqual(t && [t.plan, t.limit, "claimBy" in t, "deleteAt" in t], ["personal", 10, false, false]);
    assert.equal((await tokens().getToken(token.id))?.revokedAt, now + 1, "the sign-up token is cancelled");
    assert.equal(await teams().getTeam(team.slug, [tokenPrincipal(token.id)]), null);
    assert.deepEqual(await teams().listTeams([tokenPrincipal(token.id)]), []);
    assert.deepEqual(await tokens().listTokens(team.slug), []);
    assert.equal(await teams().createUnclaimedTeam(other.team, other.token, limits({ cap: 1 })), "created");
    const b = await stores().billing.get(team.slug);
    assert.deepEqual([b.basePlan, b.baseLimit, b.version], ["personal", 10, before + 1]);
  });

  it("cancels every token the account had, and leaves monitors and channels as they were", async () => {
    const { team, token: signupToken } = await signedUp();
    // No route issues a second token before a claim; the store must cancel one all the same.
    const second = token(team.slug, { name: "second" });
    assert.equal(await tokens().issueToken(second, 50), "created");
    const other = await signedUp();
    assert.equal(await teams().addChannel(team.slug, { name: "ops", type: "discord" }, "ct"), "created");
    assert.equal((await teams().applyMonitors(team.slug, 0, [{ ...A, channels: ["ops"] }])).ok, true);
    const before = await teams().getTeam(team.slug, [tokenPrincipal(signupToken.id)]);
    const p = person();
    assert.equal(await teams().claimTeam(team.slug, signupToken.id, p, PERSONAL, 10, now), "claimed");
    for (const id of [signupToken.id, second.id]) assert.equal((await tokens().getToken(id))?.revokedAt, now);
    assert.equal((await tokens().getToken(other.token.id))?.revokedAt, null, "another account's token");
    const after = await teams().getTeam(team.slug, [userPrincipal(p)]);
    assert.deepEqual(
      [after?.monitors, after?.channels, after?.revision],
      [before?.monitors, before?.channels, before?.revision],
    );
    assert.equal(await teams().channelSecret(team.slug, "ops"), "ct");
  });

  it("does not count the sign-up token after a claim, and frees the slot when the claimed team is deleted", async () => {
    const { team, token: signupToken } = await signedUp();
    const p = person();
    assert.equal(await teams().claimTeam(team.slug, signupToken.id, p, PERSONAL, 1, now), "claimed");
    assert.equal(await tokens().issueToken(token(team.slug, { name: "ci" }), 1), "created");
    assert.equal(await tokens().issueToken(token(team.slug, { name: "ci2" }), 1), "limit");
    assert.equal(await tokens().revokeToken(team.slug, signupToken.id, now), "not_found", "already cancelled");
    assert.equal(await teams().createTeam(otherTeam(), userPrincipal(p), p, 1, now), "limit");
    const actor = { user: userPrincipal(p), principals: [userPrincipal(p)] };
    assert.equal(await teams().deleteTeam(team.slug, 0, await billingVersion(team.slug), actor), "deleted");
    assert.equal(await teams().createTeam(otherTeam(), userPrincipal(p), p, 1, now), "created");
  });

  it("never leaves a half claim when a claim races the revocation of its token", async () => {
    for (let i = 0; i < 3; i++) {
      const { team, token } = await signedUp();
      const p = person();
      const [claimed, revoked] = await Promise.all([
        teams().claimTeam(team.slug, token.id, p, PERSONAL, 10, now),
        tokens().revokeToken(team.slug, token.id, now),
      ]);
      assert.equal(revoked, claimed === "claimed" ? "not_found" : "revoked");
      assert.equal((await tokens().getToken(token.id))?.revokedAt, now);
      assert.deepEqual(await tokens().listTokens(team.slug), []);
      const members = (await teams().members(team.slug)).map((m) => [m.principal, m.role]);
      const listed = (await teams().dueUnclaimed(team.deleteAt, 10)).map((t) => t.slug);
      if (claimed === "claimed") {
        // The claim committed first and cancelled the token itself.
        assert.deepEqual(await planOf(team.slug), PERSONAL);
        assert.deepEqual(members, [[userPrincipal(p), "owner"]]);
        assert.equal(listed.includes(team.slug), false);
        assert.equal(await billingVersion(team.slug), 1);
      } else {
        assert.equal(claimed, "not_found");
        assert.deepEqual(await planOf(team.slug), { plan: "unclaimed", limit: 3 });
        assert.deepEqual(members, []);
        assert.equal(listed.includes(team.slug), true);
        assert.equal(await billingVersion(team.slug), 0);
      }
    }
  });

  it("answers not_found for an unknown team, another team's token, a revoked token and a claimed team", async () => {
    const a = await signedUp();
    const b = await signedUp();
    const revoked = await signedUp();
    assert.equal(
      await teams().claimTeam(newUnclaimedTeam(now).slug, newToken().id, "p1", PERSONAL, 10, now),
      "not_found",
    );
    assert.equal(await teams().claimTeam(a.team.slug, b.token.id, "p1", PERSONAL, 10, now), "not_found");
    assert.equal(await tokens().revokeToken(revoked.team.slug, revoked.token.id, now), "revoked");
    assert.equal(await teams().claimTeam(revoked.team.slug, revoked.token.id, "p1", PERSONAL, 10, now), "not_found");
    assert.deepEqual(await planOf(revoked.team.slug), { plan: "unclaimed", limit: 3 });

    const results = await Promise.all([
      teams().claimTeam(a.team.slug, a.token.id, "p1", PERSONAL, 10, now),
      teams().claimTeam(a.team.slug, a.token.id, "p2", PERSONAL, 10, now),
    ]);
    assert.deepEqual([...results].sort(), ["claimed", "not_found"]);
    const winner = results[0] === "claimed" ? "user:p1" : "user:p2";
    assert.deepEqual(
      (await teams().members(a.team.slug)).map((m) => [m.principal, m.role]),
      [[winner, "owner"]],
    );
    assert.equal(await billingVersion(a.team.slug), 1);
    assert.equal(await teams().claimTeam(a.team.slug, a.token.id, "p3", PERSONAL, 10, now), "not_found");
  });

  it("answers not_found for a claim at delete_at, so it cannot race the sweep; a millisecond earlier claims", async () => {
    const { team, token } = await signedUp();
    assert.equal(await teams().claimTeam(team.slug, token.id, "p1", PERSONAL, 10, team.deleteAt), "not_found");
    assert.deepEqual(await planOf(team.slug), { plan: "unclaimed", limit: 3 });
    assert.deepEqual(await teams().members(team.slug), []);
    assert.equal((await tokens().getToken(token.id))?.revokedAt, null);
    assert.equal(await teams().claimTeam(team.slug, token.id, "p1", PERSONAL, 10, team.deleteAt - 1), "claimed");
  });

  it("answers limit when the person already created maxCreated teams, and leaves the team unclaimed", async () => {
    const { team, token } = await signedUp();
    const p = person();
    assert.equal(await teams().createTeam(otherTeam(), userPrincipal(p), p, 1, now), "created");
    assert.equal(await teams().claimTeam(team.slug, token.id, p, PERSONAL, 1, now), "limit");
    const t = await teams().getTeam(team.slug, [tokenPrincipal(token.id)]);
    assert.deepEqual(t && [t.plan, t.limit, t.claimBy, t.deleteAt], ["unclaimed", 3, team.claimBy, team.deleteAt]);
    assert.deepEqual(await teams().members(team.slug), []);
    assert.equal(await billingVersion(team.slug), 0);
    assert.equal((await tokens().getToken(token.id))?.revokedAt, null);
    assert.equal(await teams().claimTeam(team.slug, token.id, p, PERSONAL, 2, now), "claimed");
  });

  it("lists only unclaimed teams past delete_at, never a claimed or removed one", async () => {
    const expired = await signedUp();
    const claimed = await signedUp();
    const removed = await signedUp();
    const later = await signedUp(now + 1000);
    // Each applied once, so only delete_at makes it due.
    for (const s of [expired, later]) assert.equal((await teams().applyMonitors(s.team.slug, 0, [A])).ok, true);
    assert.equal(await teams().createTeam(otherTeam(), userPrincipal("p1"), "p1", 10, now), "created");
    assert.equal(await teams().claimTeam(claimed.team.slug, claimed.token.id, "p2", PERSONAL, 10, now), "claimed");
    assert.equal(await teams().removeUnclaimedTeam(removed.team.slug, 0, removed.team.deleteAt), "removed");

    const at = expired.team.deleteAt;
    assert.deepEqual(await teams().dueUnclaimed(at - 1, 5), []);
    const listed = await teams().dueUnclaimed(at, 5);
    assert.deepEqual(
      listed.map((t) => [t.slug, t.plan, t.claimBy, t.deleteAt]),
      [[expired.team.slug, "unclaimed", expired.team.claimBy, at]],
    );
    const both = (await teams().dueUnclaimed(later.team.deleteAt, 5)).map((t) => t.slug).sort();
    assert.deepEqual(both, [expired.team.slug, later.team.slug].sort());
    assert.equal((await teams().dueUnclaimed(later.team.deleteAt, 1)).length, 1);
  });

  it("removes an expired unclaimed team only with no monitors and at its revision, as delete leaves it", async () => {
    const { team, token } = await signedUp();
    const { slug, deleteAt } = team;
    assert.equal((await teams().applyMonitors(slug, 0, [A])).ok, true);
    assert.equal(await teams().removeUnclaimedTeam(slug, 1, deleteAt), "conflict", "has a monitor");
    assert.equal((await teams().applyMonitors(slug, 1, [])).ok, true);
    assert.equal(await teams().removeUnclaimedTeam(slug, 2, deleteAt - 1), "conflict", "before delete_at");
    assert.equal(await teams().removeUnclaimedTeam(slug, 1, deleteAt), "conflict", "stale revision");
    const claimed = await signedUp();
    assert.equal(await teams().claimTeam(claimed.team.slug, claimed.token.id, "p1", PERSONAL, 10, now), "claimed");
    assert.equal(await teams().removeUnclaimedTeam(claimed.team.slug, 0, deleteAt), "conflict", "claimed");

    // The claimed team holds no slot, so this one is the only unclaimed team.
    const full = signup();
    assert.equal(await teams().createUnclaimedTeam(full.team, full.token, limits({ cap: 1 })), "cap");
    assert.equal(await teams().removeUnclaimedTeam(slug, 2, deleteAt), "removed");
    assert.equal(await teams().removeUnclaimedTeam(slug, 2, deleteAt), "conflict", "already removed");
    assert.equal(await teams().getTeam(slug, [tokenPrincipal(token.id)]), null);
    assert.deepEqual(await teams().listTeams([tokenPrincipal(token.id)]), []);
    assert.equal(await tokens().getToken(token.id), null);
    assert.equal(await teams().createTeam({ ...otherTeam(), slug }, userPrincipal("p2"), "p2", 10, now), "exists");
    assert.equal(await teams().teamExists(slug), true);
    assert.equal(await teams().createUnclaimedTeam(full.team, full.token, limits({ cap: 1 })), "created", "slot freed");
  });

  it("lists and removes a team that never applied a monitor once 24 hours have passed since it was created", async () => {
    const unused = await signedUp();
    const used = await signedUp();
    // Applied once and emptied again: it applied, so it waits for delete_at.
    assert.equal((await teams().applyMonitors(used.team.slug, 0, [A])).ok, true);
    assert.equal((await teams().applyMonitors(used.team.slug, 1, [])).ok, true);
    const at = now + UNUSED_MS;
    assert.deepEqual(await teams().dueUnclaimed(at - 1, 5), []);
    assert.deepEqual(
      (await teams().dueUnclaimed(at, 5)).map((t) => [t.slug, t.revision]),
      [[unused.team.slug, 0]],
    );
    assert.equal(await teams().removeUnclaimedTeam(used.team.slug, 2, at), "conflict", "it applied once");
    assert.equal(await teams().removeUnclaimedTeam(unused.team.slug, 0, at - 1), "conflict", "under 24 hours");
    assert.equal(await teams().removeUnclaimedTeam(unused.team.slug, 0, at), "removed");
    assert.equal(await teams().getTeam(unused.team.slug, [tokenPrincipal(unused.token.id)]), null);
    assert.equal(await teams().teamExists(unused.team.slug), true, "a tombstone keeps the slug taken");
    assert.deepEqual(await teams().dueUnclaimed(at, 5), []);
  });
}
