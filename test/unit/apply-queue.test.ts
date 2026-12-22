import assert from "node:assert/strict";
import { SendMessageCommand } from "@aws-sdk/client-sqs";
import {
  applyMessages,
  MemoryApplyQueue,
  parseApplyMessage,
  SqsApplyQueue,
  type ApplyMessage,
} from "../../src/apply-queue.js";
import { applyQueueFor, cipherFor, loadConfig } from "../../src/config.js";
import type { Monitor } from "../../src/domain/types.js";
import { LocalKeyCipher } from "../../src/secrets/cipher.js";
import { KmsCipher } from "../../src/secrets/kms.js";

const m = (name: string, network: string) => ({ name, network }) as Monitor;

describe("apply queue messages", () => {
  it("names every network in the old or new list once, sorted", () => {
    const msgs = applyMessages(
      "acme",
      4,
      [],
      [m("a", "zeta"), m("b", "ethereum_mainnet")],
      [m("a", "base"), m("c", "zeta")],
    );
    assert.deepEqual(
      msgs.map((x) => x.network),
      ["base", "ethereum_mainnet", "zeta"],
    );
    assert.ok(msgs.every((x) => x.schema === "lookout.apply.v1" && x.team === "acme" && x.revision === 4));
  });

  it("always names every served network, even one neither list names", () => {
    // The recovery case: the send for a deleted chain's last monitor failed, so a later
    // no-change apply passes the (now empty) stored set twice and must still queue that chain.
    const msgs = applyMessages("acme", 2, ["ethereum_mainnet", "base"], [], []);
    assert.deepEqual(
      msgs.map((x) => x.network),
      ["base", "ethereum_mainnet"],
    );
    assert.deepEqual(
      applyMessages("acme", 2, ["ethereum_mainnet"], [m("a", "base")], []).map((x) => x.network),
      ["base", "ethereum_mainnet"],
    );
  });

  it("parses its own messages and refuses anything else", () => {
    const good: ApplyMessage = { schema: "lookout.apply.v1", team: "acme", revision: 2, network: "ethereum_mainnet" };
    assert.deepEqual(parseApplyMessage(JSON.stringify(good)), { ok: true, message: good });
    for (const bad of [
      "not json",
      "null",
      JSON.stringify({ ...good, schema: "lookout.delivery.v1" }),
      JSON.stringify({ ...good, team: "" }),
      JSON.stringify({ ...good, revision: -1 }),
      JSON.stringify({ ...good, revision: 1.5 }),
      JSON.stringify({ ...good, network: 7 }),
    ]) {
      assert.equal(parseApplyMessage(bad).ok, false, bad);
    }
  });

  it("sends each message to the FIFO queue, grouped by network, body as JSON", async () => {
    const inputs: unknown[] = [];
    const client = {
      send: async (cmd: unknown) => {
        assert.ok(cmd instanceof SendMessageCommand);
        inputs.push(cmd.input);
        return {};
      },
    };
    const q = new SqsApplyQueue("https://sqs.example/123/lookout-staging-apply.fifo", client as never);
    const msgs = applyMessages("acme", 1, [], [], [m("a", "ethereum_mainnet"), m("b", "base")]);
    await q.send(msgs);
    assert.deepEqual(inputs, [
      {
        QueueUrl: "https://sqs.example/123/lookout-staging-apply.fifo",
        MessageBody: JSON.stringify({ schema: "lookout.apply.v1", team: "acme", revision: 1, network: "base" }),
        MessageGroupId: "base",
      },
      {
        QueueUrl: "https://sqs.example/123/lookout-staging-apply.fifo",
        MessageBody: JSON.stringify({
          schema: "lookout.apply.v1",
          team: "acme",
          revision: 1,
          network: "ethereum_mainnet",
        }),
        MessageGroupId: "ethereum_mainnet",
      },
    ]);
  });
});

describe("apply queue and cipher from configuration", () => {
  const base = {
    LOOKOUT_TOKEN: "x".repeat(32),
    LOOKOUT_TOKEN_USER_ID: "user_1",
    LOOKOUT_TOKEN_EMAIL: "dev@example.com",
    LOOKOUT_OAUTH_ISSUER: "https://api.lookout.test",
    LOOKOUT_OAUTH_DEVICE_AUTHORIZATION_ENDPOINT: "https://auth.lookout.test/device",
    LOOKOUT_OAUTH_TOKEN_ENDPOINT: "https://auth.lookout.test/token",
    LOOKOUT_SECRET_KEY: Buffer.alloc(32, 1).toString("base64"),
  };
  const dynamo = { LOOKOUT_TEAMS_TABLE: "t", LOOKOUT_PLANS_TABLE: "p", LOOKOUT_ALERTS_TABLE: "a" };

  it("uses SQS when LOOKOUT_APPLY_QUEUE_URL is set", () => {
    const c = loadConfig({ ...base, ...dynamo, LOOKOUT_APPLY_QUEUE_URL: "https://sqs.example/q.fifo" });
    assert.equal(c.applyQueueUrl, "https://sqs.example/q.fifo");
    assert.ok(applyQueueFor(c) instanceof SqsApplyQueue);
  });

  it("has no queue on DynamoDB without one, so apply refuses; a memory store gets an unconsumed queue", () => {
    assert.equal(applyQueueFor(loadConfig({ ...base, ...dynamo })), null);
    assert.ok(applyQueueFor(loadConfig({ ...base, LOOKOUT_STORE: "memory" })) instanceof MemoryApplyQueue);
  });

  it("encrypts channel secrets under KMS when LOOKOUT_KMS_KEY_ID is set, else with the local key", () => {
    assert.ok(cipherFor(loadConfig({ ...base, ...dynamo, LOOKOUT_KMS_KEY_ID: "arn:aws:kms:k" })) instanceof KmsCipher);
    assert.ok(cipherFor(loadConfig({ ...base, ...dynamo })) instanceof LocalKeyCipher);
  });
});
