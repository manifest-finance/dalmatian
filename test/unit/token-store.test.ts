// DynamoTokenStore's handling of cancelled transactions, against a stub client:
// DynamoDB Local cannot be made to raise TransactionConflict on demand.
import assert from "node:assert/strict";
import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoTeamStore, DynamoTokenStore, TX_CONFLICT_ATTEMPTS } from "../../src/store/dynamo.js";
import type { TokenRecord } from "../../src/domain/tokens.js";

const cancelled = (...codes: string[]) =>
  new TransactionCanceledException({
    message: "Transaction cancelled",
    $metadata: {},
    CancellationReasons: codes.map((Code) => ({ Code })),
  });

/** A client whose sends fail with `errors` in turn, then succeed. */
function stub<S = DynamoTokenStore>(
  errors: unknown[],
  Store: new (
    db: DynamoDBDocumentClient,
    table: string,
    sleep: (ms: number) => Promise<void>,
  ) => S = DynamoTokenStore as never,
) {
  const sent: unknown[] = [];
  const db = {
    send: async (cmd: unknown) => {
      sent.push(cmd);
      const e = errors.shift();
      if (e) throw e;
      return {};
    },
  } as unknown as DynamoDBDocumentClient;
  const sleeps: number[] = [];
  const store = new Store(db, "teams", async (ms) => {
    sleeps.push(ms);
  });
  return { store, sent, sleeps };
}

const ID = "0123456789abcdef0123456789abcdef";
const record: TokenRecord = {
  id: ID,
  team: "acme",
  name: "ci",
  secretHash: "h",
  createdBy: "user_1",
  createdAt: 0,
  expiresAt: 1,
  revokedAt: null,
};
const CONFLICT = cancelled("None", "None", "TransactionConflict");
/** Transactions sent: a refused issue also reads the team item, to tell the limit from a deleted team. */
const transactions = (sent: unknown[]) => sent.filter((c) => c instanceof TransactWriteCommand).length;

describe("DynamoTokenStore transaction cancellations", () => {
  it("retries issue after a TransactionConflict on the team item, with growing backoff", async () => {
    const { store, sent, sleeps } = stub([CONFLICT, CONFLICT]);
    assert.equal(await store.issueToken(record, 50), "created");
    assert.equal(sent.length, 3);
    assert.equal(sleeps.length, 2);
    assert.ok(sleeps[0] >= 10 && sleeps[0] <= 20, String(sleeps[0]));
    assert.ok(sleeps[1] >= 20 && sleeps[1] <= 40, String(sleeps[1]));
  });

  it("retries revoke after a TransactionConflict", async () => {
    const { store, sent } = stub([CONFLICT]);
    assert.equal(await store.revokeToken("acme", ID, 5), "revoked");
    assert.equal(sent.length, 2);
  });

  it(`gives up after ${TX_CONFLICT_ATTEMPTS} attempts and rethrows`, async () => {
    const { store, sent } = stub(Array.from({ length: TX_CONFLICT_ATTEMPTS }, () => CONFLICT));
    await assert.rejects(store.issueToken(record, 50), TransactionCanceledException);
    assert.equal(sent.length, TX_CONFLICT_ATTEMPTS);
  });

  it("does not retry a cancellation with a reason that has no code, or a token-row condition failure", async () => {
    const e = cancelled("TransactionConflict", "None", "None");
    e.CancellationReasons![1] = {};
    const blank = stub([e]);
    await assert.rejects(blank.store.issueToken(record, 50), TransactionCanceledException);
    assert.equal(blank.sent.length, 1);
    const collision = stub([cancelled("ConditionalCheckFailed", "None", "ConditionalCheckFailed")]);
    await assert.rejects(collision.store.issueToken(record, 50), TransactionCanceledException);
    assert.equal(collision.sent.length, 1);
  });

  it("does not retry a failed condition: the limit and not found are answers", async () => {
    const limit = stub([cancelled("None", "None", "ConditionalCheckFailed")]);
    assert.equal(await limit.store.issueToken(record, 50), "limit");
    assert.equal(transactions(limit.sent), 1);
    const gone = stub([cancelled("ConditionalCheckFailed", "None", "None")]);
    assert.equal(await gone.store.revokeToken("acme", ID, 5), "not_found");
    assert.equal(gone.sent.length, 1);
    // A conflict alongside a failed condition is not retried either, on either side.
    const mixedIssue = stub([cancelled("TransactionConflict", "None", "ConditionalCheckFailed")]);
    assert.equal(await mixedIssue.store.issueToken(record, 50), "limit");
    assert.equal(transactions(mixedIssue.sent), 1);
    const mixed = stub([cancelled("ConditionalCheckFailed", "None", "TransactionConflict")]);
    assert.equal(await mixed.store.revokeToken("acme", ID, 5), "not_found");
    assert.equal(mixed.sent.length, 1);
  });

  it("revoke answers not found for an id of another shape, without a request", async () => {
    const { store, sent } = stub([]);
    for (const id of ["nope", "x".repeat(2000), ID.toUpperCase(), ID + "0"]) {
      assert.equal(await store.revokeToken("acme", id, 5), "not_found");
    }
    assert.equal(sent.length, 0);
  });
});

describe("DynamoTeamStore personal team creation under cancellation", () => {
  const PERSONAL = { slug: "u-0123456789abcdef0123456789abcdef", name: "Personal", plan: "personal", limit: 10 };
  const teamStub = (errors: unknown[]) => stub(errors, DynamoTeamStore);
  const TEAM_CONFLICT = cancelled("TransactionConflict", "None");

  it("retries after a TransactionConflict and reports the team the other request created", async () => {
    const s = teamStub([TEAM_CONFLICT, cancelled("ConditionalCheckFailed", "None")]);
    assert.equal(await s.store.createPersonalTeam(PERSONAL, "user:user_1"), "exists");
    assert.equal(s.sent.length, 2);
    assert.equal(s.sleeps.length, 1);
  });

  it("creates on the retry when the conflicting write was not a create", async () => {
    const s = teamStub([TEAM_CONFLICT]);
    assert.equal(await s.store.createPersonalTeam(PERSONAL, "user:user_1"), "created");
    assert.equal(s.sent.length, 2);
  });

  it("an existing team is reported at once, without a retry", async () => {
    const s = teamStub([cancelled("ConditionalCheckFailed", "None")]);
    assert.equal(await s.store.createPersonalTeam(PERSONAL, "user:user_1"), "exists");
    assert.equal(s.sent.length, 1);
    assert.deepEqual(s.sleeps, []);
  });
});
