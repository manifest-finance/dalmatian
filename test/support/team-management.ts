// What every team store must do for team management; run against the memory store and DynamoDB Local.
// Each test works on teams with fresh random slugs and creators, so the suite can share tables with other tests.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { userPrincipal } from "../../src/auth/verifier.js";
import { hashSecret, newToken, tokenPrincipal } from "../../src/domain/tokens.js";
import { newAttemptId } from "../../src/domain/billing.js";
import { newInvite, type Actor, type InviteRecord } from "../../src/domain/teams.js";
import type { Monitor } from "../../src/domain/types.js";
import type { Stores } from "../../src/store/types.js";

const DAY = 24 * 3600_000;
const rand = () => randomBytes(4).toString("hex");

export function teamManagementStoreTests(stores: () => Stores) {
  // The real clock: DynamoDB Local is not told about a fake one, and nothing here waits on expiry by TTL.
  const now = Date.now();
  const teams = () => stores().teams;
  const owner = () => userPrincipal(`u_${rand()}`);
  /** A person acting through their user principal, and any organizations given. */
  const as = (user: string, ...orgs: string[]): Actor => ({ user, principals: [user, ...orgs] });
  const team = (slug = `tm-${rand()}`) => ({ slug, name: "Team", plan: "personal", limit: 10 });
  async function created(o = owner()) {
    const t = team();
    assert.equal(await teams().createTeam(t, o, o.slice(5), 10, now), "created");
    return { slug: t.slug, owner: o };
  }
  const invite = (slug: string, extra: Partial<InviteRecord> = {}): InviteRecord => {
    const { id, secret } = newInvite();
    return {
      id,
      team: slug,
      role: "member",
      label: null,
      secretHash: hashSecret(secret),
      createdBy: "user_1",
      createdAt: now,
      expiresAt: now + 7 * DAY,
      ...extra,
    };
  };

  it("creates a team owned by its creator, and lists it with the owner's role", async () => {
    const { slug, owner: o } = await created();
    const t = await teams().getTeam(slug, [o]);
    assert.equal(t?.name, "Team");
    assert.deepEqual(await teams().members(slug), [{ principal: o, role: "owner", label: null, addedAt: now }]);
    assert.deepEqual(
      (await teams().listTeams([o])).map((x) => x.slug),
      [slug],
    );
  });

  it("refuses a taken slug and a creator's eleventh live team, and counts a deleted team out", async () => {
    const { slug } = await created();
    assert.equal(await teams().createTeam(team(slug), owner(), "someone", 10, now), "exists");
    const o = owner();
    const slugs: string[] = [];
    for (let i = 0; i < 10; i++) {
      const t = team();
      slugs.push(t.slug);
      assert.equal(await teams().createTeam(t, o, o, 10, now), "created");
    }
    assert.equal(await teams().createTeam(team(), o, o, 10, now), "limit");
    assert.equal(await teams().deleteTeam(slugs[0], 0, 0, as(o)), "deleted");
    assert.equal(await teams().createTeam(team(), o, o, 10, now), "created");
    // The deleted slug stays taken.
    assert.equal(await teams().createTeam(team(slugs[0]), owner(), "x", 10, now), "exists");
    assert.equal(await teams().teamExists(slugs[0]), true);
  });

  it("renames a team", async () => {
    const { slug, owner: o } = await created();
    assert.equal(await teams().renameTeam(slug, "Renamed", as(o)), "renamed");
    assert.equal((await teams().getTeam(slug, [o]))?.name, "Renamed");
  });

  it("deletes only at the revision and billing version given, with no monitors, and hides the team", async () => {
    const { slug, owner: o } = await created();
    const m: Monitor = {
      name: "A",
      network: "ethereum_mainnet",
      address: "0x0000000000000000000000000000000000000001",
      events: ["event Upgraded(address indexed implementation)"],
      expression: null,
      severity: "HIGH",
      channels: [],
      enabled: true,
    };
    assert.equal((await teams().applyMonitors(slug, 0, [m])).ok, true);
    assert.equal(await teams().deleteTeam(slug, 1, 0, as(o)), "conflict", "has a monitor");
    assert.equal((await teams().applyMonitors(slug, 1, [])).ok, true);
    assert.equal(await teams().deleteTeam(slug, 1, 0, as(o)), "conflict", "stale revision");
    assert.equal(await teams().deleteTeam(slug, 2, 5, as(o)), "conflict", "billing version moved");
    const inv = invite(slug);
    assert.equal(await teams().createInvite(inv, 50, now, as(o)), "created");
    assert.equal(await teams().deleteTeam(slug, 2, 0, as(o)), "deleted");
    assert.equal(await teams().deleteTeam(slug, 2, 0, as(o)), "conflict", "already deleted");
    await teams().clearDeletedTeam(slug, o);
    assert.equal(await teams().getTeam(slug, [o]), null);
    assert.deepEqual(await teams().listTeams([o]), []);
    assert.deepEqual(await teams().members(slug), []);
    assert.equal(await teams().getInvite(inv.id), null);
    assert.equal(await teams().acceptInvite(inv, as(owner()), now), "not_found");
    // An apply planned before the delete fails on its revision.
    assert.equal((await teams().applyMonitors(slug, 2, [m])).ok, false);
  });

  it("changes roles and removes members, keeping at least one person as owner", async () => {
    const { slug, owner: o } = await created();
    const org = `org:org_${rand()}`;
    await stores().teams.addMember(slug, org);
    // The organization reads as an owner but does not count: the only person who owns the team stays.
    assert.equal(await teams().setRole(slug, o, "member", now, as(o)), "last_owner");
    assert.equal(await teams().removeMember(slug, o, as(o)), "last_owner");
    const second = owner();
    const inv = invite(slug);
    await teams().createInvite(inv, 50, now, as(o));
    assert.equal(await teams().acceptInvite(inv, as(second), now), "joined");
    assert.equal(await teams().setRole(slug, second, "owner", now + 1, as(o)), "updated");
    assert.equal(await teams().setRole(slug, o, "member", now, as(o)), "updated");
    // o is a member now; the remaining owner acts from here.
    assert.equal(await teams().removeMember(slug, second, as(second)), "last_owner");
    assert.equal(await teams().removeMember(slug, org, as(second)), "removed");
    assert.equal(await teams().removeMember(slug, org, as(second)), "not_found");
    assert.equal(await teams().setRole(slug, "user:nobody", "owner", now, as(second)), "not_found");
    const members = await teams().members(slug);
    assert.deepEqual(
      members.map((m) => [m.principal, m.role]).sort(),
      [
        [o, "member"],
        [second, "owner"],
      ].sort(),
    );
    assert.equal(await teams().getTeam(slug, [org]), null);
  });

  it("never lets two concurrent demotions leave a team without an owner", async () => {
    const { slug, owner: a } = await created();
    const b = owner();
    const inv = invite(slug, { role: "owner" });
    await teams().createInvite(inv, 50, now, as(a));
    await teams().acceptInvite(inv, as(b), now);
    // Each steps down; whichever commits second would leave no owner.
    const results = await Promise.all([
      teams().setRole(slug, a, "member", now, as(a)),
      teams().setRole(slug, b, "member", now, as(b)),
    ]);
    assert.deepEqual([...results].sort(), ["last_owner", "updated"]);
    const owners = (await teams().members(slug)).filter((m) => (m.role ?? "owner") === "owner");
    assert.equal(owners.length, 1);
  });

  it("lists team tokens as members of no kind: members() leaves them out", async () => {
    const { slug, owner: o } = await created();
    const { id, secret } = newToken();
    const issued = await stores().tokens.issueToken(
      {
        id,
        team: slug,
        name: "ci",
        secretHash: hashSecret(secret),
        createdBy: o,
        createdAt: now,
        expiresAt: now + DAY,
        revokedAt: null,
      },
      50,
    );
    assert.equal(issued, "created");
    assert.ok(await teams().getTeam(slug, [tokenPrincipal(id)]));
    assert.deepEqual(
      (await teams().members(slug)).map((m) => m.principal),
      [o],
    );
  });

  it("stores invites, lists the open ones, and revokes or redeems each once", async () => {
    const { slug, owner: o } = await created();
    const a = invite(slug, { label: "a@example.com", role: "owner" });
    const b = invite(slug, { createdAt: now + 1 });
    const expired = invite(slug, { createdAt: now - 8 * DAY, expiresAt: now - DAY });
    for (const i of [a, b, expired]) assert.equal(await teams().createInvite(i, 50, now, as(o)), "created");
    assert.deepEqual(
      (await teams().listInvites(slug, now)).map((i) => i.id),
      [a.id, b.id],
    );
    assert.deepEqual(await teams().getInvite(a.id), a);
    assert.equal(await teams().revokeInvite(slug, expired.id, now, as(o)), "not_found");
    assert.equal(await teams().revokeInvite("other-team", b.id, now, as(o)), "not_found");
    assert.equal(await teams().revokeInvite(slug, b.id, now, as(o)), "revoked");
    assert.equal(await teams().revokeInvite(slug, b.id, now, as(o)), "not_found");
    assert.equal(await teams().getInvite(b.id), null);

    const joiner = owner();
    assert.equal(await teams().acceptInvite(a, as(joiner), now), "joined");
    assert.equal(await teams().acceptInvite(a, as(owner()), now), "not_found");
    assert.equal(await teams().getInvite(a.id), null);
    const m = (await teams().members(slug)).find((x) => x.principal === joiner);
    assert.deepEqual(m, { principal: joiner, role: "owner", label: "a@example.com", addedAt: now });
    assert.equal(await teams().acceptInvite(expired, as(owner()), now), "not_found");
  });

  it("answers member, without spending the invite, for a principal already in the team", async () => {
    const { slug, owner: o } = await created();
    const i = invite(slug);
    await teams().createInvite(i, 50, now, as(o));
    assert.equal(await teams().acceptInvite(i, as(o), now), "member");
    assert.deepEqual(
      (await teams().listInvites(slug, now)).map((x) => x.id),
      [i.id],
    );
  });

  it("holds at most the open-invite limit, counting expired invites out, even under concurrent creation", async () => {
    const { slug, owner: o } = await created();
    await teams().createInvite(invite(slug, { expiresAt: now - 1 }), 3, now - 2, as(o));
    const results = await Promise.all(
      Array.from({ length: 6 }, () => teams().createInvite(invite(slug), 3, now, as(o))),
    );
    assert.equal(results.filter((r) => r === "created").length, 3);
    assert.equal((await teams().listInvites(slug, now)).length, 3);
  });

  it("refuses one of two owners demoting each other at once: authority is checked at the write", async () => {
    const { slug, owner: a } = await created();
    const b = owner();
    const c = owner();
    for (const p of [b, c]) {
      const inv = invite(slug, { role: "owner" });
      await teams().createInvite(inv, 50, now, as(a));
      assert.equal(await teams().acceptInvite(inv, as(p), now), "joined");
    }
    // With three owners neither demotion leaves the team ownerless, so only authority decides: whichever commits
    // first leaves the other caller a member, who must then be refused.
    const results = await Promise.all([
      teams().setRole(slug, b, "member", now, as(a)),
      teams().setRole(slug, a, "member", now, as(b)),
    ]);
    assert.deepEqual([...results].sort(), ["forbidden", "updated"]);
    const roles = Object.fromEntries((await teams().members(slug)).map((m) => [m.principal, m.role]));
    assert.equal([roles[a], roles[b]].filter((r) => r === "owner").length, 1);
    assert.equal(roles[c], "owner");
  });

  it("refuses every owner-only write from an actor demoted after the route checked them", async () => {
    const { slug, owner: a } = await created();
    const b = owner();
    const inv = invite(slug, { role: "owner" });
    await teams().createInvite(inv, 50, now, as(a));
    await teams().acceptInvite(inv, as(b), now);
    const open = invite(slug);
    assert.equal(await teams().createInvite(open, 50, now, as(a)), "created");
    assert.equal(await teams().setRole(slug, b, "member", now, as(a)), "updated");
    // b passed an owner check before this demotion; each write re-checks inside the store.
    assert.equal(await teams().renameTeam(slug, "Mine", as(b)), "forbidden");
    assert.equal(await teams().createInvite(invite(slug), 50, now, as(b)), "forbidden");
    assert.equal(await teams().revokeInvite(slug, open.id, now, as(b)), "forbidden");
    assert.equal(await teams().setRole(slug, a, "member", now, as(b)), "forbidden");
    assert.equal(await teams().removeMember(slug, a, as(b)), "forbidden");
    assert.equal(await teams().deleteTeam(slug, 0, 0, as(b)), "forbidden");
    assert.equal((await teams().getTeam(slug, [a]))?.name, "Team");
    // Leaving as oneself needs no ownership.
    assert.equal(await teams().removeMember(slug, b, as(b)), "removed");
  });

  it("deletes a team of one only while nobody else belongs to it, with onlyMember", async () => {
    const { slug, owner: o } = await created();
    const org = `org:org_${rand()}`;
    const v = (await stores().billing.get(slug)).version;
    await stores().teams.addMember(slug, org);
    assert.equal(await teams().deleteTeam(slug, 0, v, as(o), { onlyMember: o }), "conflict");
    assert.ok(await teams().getTeam(slug, [org]));
    assert.equal(await teams().removeMember(slug, org, as(o)), "removed");
    assert.equal(await teams().deleteTeam(slug, 0, v, as(o), { onlyMember: o }), "deleted");
  });

  it("names a deleted team to its members until it is cleared, and never a team that exists", async () => {
    const { slug, owner: o } = await created();
    const { slug: other } = await created();
    const b = owner();
    const inv = invite(slug);
    assert.equal(await teams().createInvite(inv, 50, now, as(o)), "created");
    const joining = invite(slug);
    assert.equal(await teams().createInvite(joining, 50, now, as(o)), "created");
    assert.equal(await teams().acceptInvite(joining, as(b), now), "joined");
    assert.deepEqual(await teams().deletedTeams(o, [slug, other, "never-stored"]), []);
    // Clearing is for deleted teams only.
    await teams().clearDeletedTeam(slug, o);
    assert.equal((await teams().members(slug)).length, 2);
    assert.equal(await teams().deleteTeam(slug, 0, (await stores().billing.get(slug)).version, as(o)), "deleted");
    assert.deepEqual(await teams().deletedTeams(o), [slug]);
    assert.deepEqual(await teams().deletedTeams(b), [slug]);
    assert.deepEqual(await teams().listTeams([o]), []);
    await teams().clearDeletedTeam(slug, o);
    await teams().clearDeletedTeam(slug, o);
    assert.deepEqual(await teams().members(slug), []);
    assert.equal(await teams().getInvite(inv.id), null);
    assert.deepEqual(await teams().deletedTeams(o), []);
    // Named directly, a deleted slug still answers.
    assert.deepEqual(await teams().deletedTeams(o, [slug, other]), [slug]);
  });

  it("lets a person leave only as their own user, never as the organization they came through", async () => {
    const { slug, owner: o } = await created();
    const org = `org:org_${rand()}`;
    await stores().teams.addMember(slug, org);
    assert.equal(await teams().setRole(slug, org, "member", now, as(o)), "updated");
    const viaOrg = as(owner(), org);
    assert.equal(await teams().removeMember(slug, org, viaOrg), "forbidden");
    assert.ok((await teams().members(slug)).some((m) => m.principal === org));
    // An owner may remove the organization.
    assert.equal(await teams().removeMember(slug, org, as(o)), "removed");
  });

  it("answers member, leaving the code open, for a person who belongs through an organization", async () => {
    const { slug, owner: o } = await created();
    const org = `org:org_${rand()}`;
    await stores().teams.addMember(slug, org);
    const i = invite(slug, { role: "owner" });
    await teams().createInvite(i, 50, now, as(o));
    const person = owner();
    assert.equal(await teams().acceptInvite(i, as(person, org), now), "member");
    assert.deepEqual(
      (await teams().listInvites(slug, now)).map((x) => x.id),
      [i.id],
    );
    assert.ok(!(await teams().members(slug)).some((m) => m.principal === person));
  });

  it("refuses a reservation and a token for a deleted team, and stops its tokens authenticating", async () => {
    const { slug, owner: o } = await created();
    const token = () => {
      const { id, secret } = newToken();
      return {
        id,
        team: slug,
        name: "ci",
        secretHash: hashSecret(secret),
        createdBy: o,
        createdAt: now,
        expiresAt: now + DAY,
        revokedAt: null,
      };
    };
    const before = token();
    assert.equal(await stores().tokens.issueToken(before, 50), "created");
    const version = (await stores().billing.get(slug)).version;
    // The delete commits first; the route has not revoked the token yet.
    assert.equal(await teams().deleteTeam(slug, 0, version, as(o)), "deleted");
    assert.equal(await stores().tokens.getToken(before.id), null);
    assert.equal(await stores().tokens.issueToken(token(), 50), "gone");
    const attempt = { id: newAttemptId(), team: slug, plan: "pro", request: {}, reservedAt: now, createdBy: o };
    assert.equal(await stores().billing.reserve(attempt, version), "gone");
    assert.equal(await stores().billing.getAttempt(slug, attempt.id), null);
    // Nor does a channel, or its secret, land on the tombstone.
    assert.equal(await teams().addChannel(slug, { name: "late", type: "discord" }, "ct-late"), "gone");
    assert.equal(await teams().channelSecret(slug, "late"), null);
  });
}
