// The alert path's DynamoDB implementations against DynamoDB Local. Set
// DYNAMODB_ENDPOINT (CI runs the amazon/dynamodb-local service; locally:
//   docker run --rm -p 8000:8000 amazon/dynamodb-local
//   DYNAMODB_ENDPOINT=http://127.0.0.1:8000 npm test
// Without it these tests are skipped, and say so.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { CreateTableCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoDeadmanStore } from "../../src/alerts/deadman.js";
import { createStateTable } from "../../src/alerts/dynamo-tables.js";
import { toHistoryAlert } from "../../src/alerts/types.js";
import { DynamoAlertStore, documentClient } from "../../src/store/dynamo.js";
import { tableDefinitions } from "../../src/store/dynamo-tables.js";
import { TX, alert } from "./support.js";

const endpoint = process.env.DYNAMODB_ENDPOINT;

(endpoint ? describe : describe.skip)("alert path on DynamoDB Local", () => {
  let db: DynamoDBDocumentClient;
  let tables: { alerts: string; state: string };

  before(async () => {
    const config = { endpoint, region: "us-east-2", credentials: { accessKeyId: "local", secretAccessKey: "local" } };
    const client = new DynamoDBClient(config);
    db = documentClient(config);
    const suffix = randomBytes(4).toString("hex");
    tables = { alerts: `alerts-${suffix}`, state: `alert-state-${suffix}` };
    // The control plane's alerts table definition, so history is tested on the deployed layout.
    const alertsDef = tableDefinitions({ teams: "unused", plans: "unused", alerts: tables.alerts }).find(
      (d) => d.TableName === tables.alerts,
    )!;
    await client.send(new CreateTableCommand(alertsDef));
    await createStateTable(client, tables.state);
  });

  describe("history through the control plane's DynamoAlertStore", () => {
    it("records once per alert, and status/alerts read what the router wrote", async () => {
      const store = new DynamoAlertStore(db, tables.alerts);
      const a1 = toHistoryAlert(alert({ occurred_at: "2026-12-01T12:00:00Z" }));
      const a2 = toHistoryAlert(alert({ occurred_at: "2026-12-01T12:01:00Z", tx_hash: TX(2) }));
      const b1 = toHistoryAlert(alert({ occurred_at: "2026-12-01T12:02:00Z", monitor: "other", tx_hash: TX(3) }));
      await store.record("acme", a1);
      await store.record("acme", a1);
      await store.record("acme", a2);
      await store.record("acme", b1);
      await store.record("globex", a1);
      const now = Date.parse("2026-12-01T12:30:00Z");
      const ids = async (o: { monitor?: string }) =>
        (await store.list("acme", { limit: 100, now, ...o })).map((a) => a.id);
      assert.deepEqual(await ids({}), [b1.id, a2.id, a1.id]);
      assert.deepEqual(await ids({ monitor: "big-transfer" }), [a2.id, a1.id]);
      const [read] = await store.list("acme", { monitor: "other", limit: 1, now });
      const { log_index: _ignored, ...asApi } = b1;
      assert.deepEqual(read, asApi, "the API's Alert shape, log_index not returned");
      const summary = await store.summary("acme", ["big-transfer", "other"], now);
      assert.deepEqual(summary.get("big-transfer"), { lastAlertAt: a2.at, alerts24h: 2 });
    });
  });

  // DynamoRouterState runs the shared RouterState contract in state.test.ts.

  describe("DynamoDeadmanStore", () => {
    it("records seen forward only, and claims each transition once", async () => {
      const now = Date.parse("2026-12-01T12:10:00Z");
      const s = new DynamoDeadmanStore(db, tables.state, () => now);
      await s.recordSeen("e1", "2026-12-01T12:00:00Z");
      await s.recordSeen("e1", "2026-12-01T11:00:00Z");
      const rec = await s.get("e1");
      assert.equal(rec.lastSeen, "2026-12-01T12:00:00.000Z");
      assert.equal(await s.claimRaise("e1", rec.lastSeen!, "r1"), true);
      assert.equal(await s.claimRaise("e1", rec.lastSeen!, "r1"), false);
      await s.confirmRaise("e1", "r1");
      assert.deepEqual(await s.get("e1"), { lastSeen: rec.lastSeen, raisedAt: "r1", raisedFor: rec.lastSeen });
      assert.equal(await s.claimResolve("e1", "r1", "x"), false, "no new heartbeat yet");
      await s.recordSeen("e1", "2026-12-01T12:05:00Z");
      assert.equal(await s.claimResolve("e1", "r1", "x"), true);
      await s.confirmResolve("e1", "r1");
      assert.deepEqual(await s.get("e1"), { lastSeen: "2026-12-01T12:05:00.000Z" });
    });
  });
});

if (!endpoint) {
  describe("alert path on DynamoDB Local", () => {
    it("is skipped: DYNAMODB_ENDPOINT is not set");
  });
}
