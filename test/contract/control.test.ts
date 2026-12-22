// Ported from lookout-skills mock/control.test.ts. The mock's /__mock/seed is a
// test seam here: startTestServer({ seedRoutes: true }) adds it around the
// production handler, which never serves it (last test). Not ported: the
// /__mock/approve tests, since device approval happens at the identity provider.
import assert from "node:assert/strict";
import { startTestServer, type TestServer } from "../support/server.js";

describe("test seams (ported from mock/control.test.ts)", () => {
  const test = it;
  let mock: TestServer;
  beforeEach(async () => { mock = await startTestServer({ seedRoutes: true }); });
  afterEach(async () => { await mock.close(); });

  const json = (path: string, body: unknown) =>
    fetch(mock.url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const api = async (path: string) => (await fetch(mock.url + path, { headers: { authorization: "Bearer test-token" } })).json() as Promise<any>;

  test("seeding alerts makes them appear in the alert list", async () => {
    const alert = { id: "a1", monitor: "Mint", severity: "HIGH", at: new Date().toISOString(), network: "ethereum_mainnet", tx_hash: "0x" + "ab".repeat(32), summary: "mint" };
    assert.equal((await json("/__mock/seed", { team: "acme", alerts: [alert] })).status, 200);
    const list = await api("/v1/teams/acme/alerts");
    assert.deepEqual(list.alerts.map((a: any) => a.id), ["a1"]);
  });

  test("seeding monitors normalises them and bumps the revision", async () => {
    const before = (await api("/v1/teams/acme/monitors")).revision;
    const m = { name: "Bridge paused", network: "ethereum_mainnet", address: "0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD", events: ["event Paused(address account)"], severity: "HIGH", channels: ["security"] };
    assert.equal((await json("/__mock/seed", { team: "acme", monitors: [m] })).status, 200);
    const got = await api("/v1/teams/acme/monitors");
    assert.equal(got.revision, before + 1);
    assert.equal(got.monitors[0].address, m.address.toLowerCase());
    assert.equal(got.monitors[0].enabled, true);
    assert.equal(got.monitors[0].expression, null);
  });

  test("seeding an unknown team is a 404", async () => {
    for (const team of ["nope", "constructor", "__proto__"]) {
      assert.equal((await json("/__mock/seed", { team, monitors: [] })).status, 404, team);
    }
  });

  test("the production handler has no seed route", async () => {
    const plain = await startTestServer();
    try {
      const res = await fetch(plain.url + "/__mock/seed", { method: "POST", body: JSON.stringify({ team: "acme", monitors: [] }) });
      assert.equal(res.status, 404);
      assert.equal(plain.team("acme").revision, 0);
    } finally {
      await plain.close();
    }
  });
});
