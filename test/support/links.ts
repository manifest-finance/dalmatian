// What every LinkStore must do; run against the memory store and DynamoDB Local.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { ChannelLink, Stores } from "../../src/store/types.js";

export function linkStoreTests(stores: () => Stores) {
  // The real clock: DynamoDB Local removes items whose expiry has passed.
  const link = (extra: Partial<ChannelLink> = {}): ChannelLink => ({
    id: randomBytes(32).toString("base64url"),
    identity: { id: "user_1", email: "dev@example.com", principals: ["user:user_1", "org:org_1"] },
    team: "acme",
    name: "alerts",
    type: "discord",
    expiresAt: (Math.floor(Date.now() / 1000) + 900) * 1000,
    session: null,
    spent: false,
    ...extra,
  });

  it("returns a stored link, and null for an unknown or expired one", async () => {
    const l = link();
    await stores().links.put(l);
    assert.deepEqual(await stores().links.get(l.id, Date.now()), l);
    assert.equal(await stores().links.get("nope", Date.now()), null);
    assert.equal(await stores().links.get(l.id, l.expiresAt), null);
  });

  it("binds the latest browser until the link is spent, and stays readable after", async () => {
    const l = link();
    await stores().links.put(l);
    await stores().links.bind(l.id, "first");
    await stores().links.bind(l.id, "second");
    assert.equal((await stores().links.get(l.id, Date.now()))?.session, "second");
    await stores().links.spend(l.id);
    await stores().links.bind(l.id, "third");
    assert.deepEqual(await stores().links.get(l.id, Date.now()), { ...l, session: "second", spent: true });
  });

  it("never creates a link by binding or spending an unknown one", async () => {
    const { id } = link();
    await stores().links.bind(id, "s");
    await stores().links.spend(id);
    assert.equal(await stores().links.get(id, Date.now()), null);
  });

  it("is never taken for a plan", async () => {
    const l = link();
    await stores().links.put(l);
    for (const id of [l.id, `link#${l.id}`]) assert.equal(await stores().plans.get(id, Date.now()), null);
  });
}
