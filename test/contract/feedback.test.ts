// POST /v1/teams/{team}/feedback, ported from lookout-skills mock/feedback.test.ts, plus the
// notification, which the mock does not have.
import assert from "node:assert/strict";
import { createApp } from "../../src/app.js";
import { assertMatchesContract } from "../../src/contract/openapi.js";
import { AuthorizationErrorException, type PublishCommand, type SNSClient } from "@aws-sdk/client-sns";
import {
  feedbackSubject,
  feedbackText,
  lastGapEmailNote,
  MemoryFeedbackNotifier,
  notifyFailure,
  SnsFeedbackNotifier,
} from "../../src/feedback/notify.js";

const TOPIC = "arn:aws:sns:us-east-2:111111111111:lookout-staging-feedback";
import { startTestServer, type TestServer, type TestServerOptions } from "../support/server.js";

const FEEDBACK = "/v1/teams/{team}/feedback";

describe("feedback", () => {
  let clock = Date.parse("2026-12-08T10:00:00Z");
  let mock: TestServer;
  const start = async (o: TestServerOptions = {}) => {
    await mock?.close();
    mock = await startTestServer({ now: () => clock, ...o });
  };
  beforeEach(async () => {
    clock = Date.parse("2026-12-08T10:00:00Z");
    await start();
  });
  afterEach(async () => {
    await mock.close();
  });

  async function call(method: string, path: string, template: string, o: { token?: string; body?: unknown; raw?: string } = {}) {
    const res = await fetch(mock.url + path, {
      method,
      headers: { authorization: `Bearer ${o.token ?? "test-token"}`, "content-type": "application/json" },
      body: o.raw ?? (o.body !== undefined ? JSON.stringify(o.body) : undefined),
    });
    const text = await res.text();
    const body = text ? JSON.parse(text) : undefined;
    assertMatchesContract(method, template, res.status, body);
    return { status: res.status, body };
  }
  const send = (body: unknown, o: { token?: string; team?: string } = {}) =>
    call("POST", `/v1/teams/${o.team ?? "acme"}/feedback`, FEEDBACK, { body, token: o.token });
  const stored = () => mock.stores.feedback.submissions;

  it("a member sends feedback with context; it is stored, sent to the team and acknowledged with a reference", async () => {
    const message = "apply printed 500 twice.\nTx 0x" + "ab".repeat(32) + " on 0x" + "cd".repeat(20);
    const context = { monitor: "Bridge paused", command: "dalmatian apply --team acme", client: "dalmatian-cli/0.1.0" };
    const r = await send({ type: "bug", message, context });
    assert.equal(r.status, 201);
    assert.match(r.body.id, /^[0-9a-f]{32}$/);
    assert.deepEqual(r.body, { id: r.body.id, type: "bug", created_at: "2026-12-08T10:00:00.000Z" });
    assert.deepEqual(stored(), [
      {
        id: r.body.id,
        team: "acme",
        type: "bug",
        message,
        context,
        submittedBy: "user_1",
        email: "dev@example.com",
        createdAt: clock,
      },
    ]);
    assert.deepEqual(mock.feedback!.sent, stored());
    for (const type of ["feedback", "feature"]) assert.equal((await send({ type, message: "x" })).status, 201, type);
  });

  it("a team token may send feedback for its team", async () => {
    const issued = await call("POST", "/v1/teams/acme/tokens", "/v1/teams/{team}/tokens", { body: { name: "agent" } });
    const r = await send({ type: "feature", message: "a pause command" }, { token: issued.body.token });
    assert.equal(r.status, 201);
    assert.equal(stored()[0].submittedBy, `token:${issued.body.id}`);
    assert.equal(stored()[0].email, "");
  });

  it("refuses a malformed or oversized body", async () => {
    for (const b of [
      {},
      { type: "bug" },
      { message: "x" },
      { type: "praise", message: "x" },
      { type: "bug", message: "" },
      { type: "bug", message: "   \n\t" },
      { type: "bug", message: "bell\u0007" },
      { type: "bug", message: "x".repeat(4001) },
      { type: "bug", message: "x", extra: 1 },
      { type: "bug", message: "x", context: null },
      { type: "bug", message: "x", context: [] },
      { type: "bug", message: "x", context: { other: "y" } },
      { type: "bug", message: "x", context: { monitor: "" } },
      { type: "bug", message: "x", context: { monitor: "m".repeat(65) } },
      { type: "bug", message: "x", context: { command: "c".repeat(501) } },
      { type: "bug", message: "x", context: { client: "two\nlines" } },
      { type: "bug", message: "x", context: { client: 1 } },
      [],
      "bug",
    ]) {
      const r = await send(b);
      assert.equal(r.status, 422, JSON.stringify(b).slice(0, 80));
      assert.equal(r.body.error.code, "validation_failed");
    }
    assert.equal((await send({ type: "bug", message: "x".repeat(4000) })).status, 201);
    assert.equal((await call("POST", "/v1/teams/acme/feedback", FEEDBACK, { raw: "{" })).status, 422);
    assert.equal(stored().length, 1);
  });

  it("refuses a submission that carries a credential, naming the kind and never the value", async () => {
    const secrets: [string, string][] = [
      ["lkt_" + "0".repeat(32) + "_" + "A".repeat(43), "team token"],
      ["https://discord.com/api/webhooks/123456789/" + "a".repeat(60), "Discord webhook"],
      ["https://hooks.slack.com/services/T000/B000/" + "x".repeat(24), "Slack webhook"],
      ["-----BEGIN OPENSSH PRIVATE KEY-----", "private key"],
      ["AKIA" + "ABCDEFGHIJKLMNOP", "AWS access key"],
      ["ghp_" + "a".repeat(36), "GitHub token"],
      ["sk_live_" + "a".repeat(24), "Stripe key"],
      ["eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.c2lnbmF0dXJlc2lnbmF0dXJl", "JSON Web Token"],
      ["Authorization: Bearer " + "a".repeat(40), "bearer token"],
      ["https://eth-mainnet.g.alchemy.com/v2/" + "k".repeat(32), "RPC URL"],
    ];
    for (const [secret, kind] of secrets) {
      for (const body of [
        { type: "bug", message: `it failed with ${secret} in the log` },
        { type: "bug", message: "see command", context: { command: `curl -H x ${secret}`.slice(0, 500) } },
      ]) {
        const r = await send(body);
        assert.equal(r.status, 422, kind);
        assert.match(r.body.error.message, new RegExp(kind), kind);
        assert.match(r.body.error.message, /^body\/(message|context\/command) /);
        assert.ok(!r.body.error.message.includes(secret), kind);
      }
    }
    assert.equal(stored().length, 0);
    assert.equal(mock.feedback!.sent.length, 0);
  });

  it("a team may send 20 submissions per UTC day; the next is quota_exceeded until the day turns", async () => {
    for (let i = 0; i < 20; i++) assert.equal((await send({ type: "feedback", message: `n${i}` })).status, 201);
    const over = await send({ type: "feedback", message: "one more" });
    assert.equal(over.status, 403);
    assert.equal(over.body.error.code, "quota_exceeded");
    assert.equal(over.body.error.details.limit, 20);
    // Another team's day is its own.
    await mock.stores.teams.addMember("globex", "user:user_1");
    assert.equal((await send({ type: "feedback", message: "globex" }, { team: "globex" })).status, 201);
    clock = Date.parse("2026-12-09T00:00:00Z");
    assert.equal((await send({ type: "feedback", message: "next day" })).status, 201);
    assert.equal(mock.feedback!.sent.length, 22);
  });

  it("a gap is never refused for volume and does not use the feedback quota", async () => {
    for (let i = 0; i < 20; i++) assert.equal((await send({ type: "feedback", message: `n${i}` })).status, 201);
    for (let i = 0; i < 30; i++) {
      const r = await send({ type: "gap", message: `Wanted: absence alerts ${i}` });
      assert.equal(r.status, 201);
      assert.equal(r.body.type, "gap");
    }
    assert.equal((await send({ type: "bug", message: "over" })).status, 403);
    clock = Date.parse("2026-12-09T00:00:00Z");
    for (let i = 0; i < 30; i++) assert.equal((await send({ type: "gap", message: `g${i}` })).status, 201);
    for (let i = 0; i < 20; i++) assert.equal((await send({ type: "feature", message: `f${i}` })).status, 201);
  });

  it("the first 50 gaps of a team's UTC day are emailed, the 50th says later ones are stored only", async () => {
    for (let i = 0; i < 51; i++) assert.equal((await send({ type: "gap", message: `g${i}` })).status, 201);
    assert.equal(stored().length, 51);
    assert.equal(mock.feedback!.sent.length, 50);
    assert.equal(mock.feedback!.notes[0], undefined);
    assert.equal(mock.feedback!.notes[49], lastGapEmailNote("acme"));
    // Another team's day is its own.
    await mock.stores.teams.addMember("globex", "user:user_1");
    assert.equal((await send({ type: "gap", message: "globex" }, { team: "globex" })).status, 201);
    assert.equal(mock.feedback!.sent.length, 51);
    clock = Date.parse("2026-12-09T00:00:00Z");
    assert.equal((await send({ type: "gap", message: "next day" })).status, 201);
    assert.equal(mock.feedback!.sent.length, 52);
    assert.equal(mock.feedback!.notes[51], undefined);
  });

  it("a gap whose day count fails is still stored, answered 201 and emailed, and the warning names the error", async () => {
    const warns: { msg: string; fields?: Record<string, unknown> }[] = [];
    await start({
      wrap: (deps) =>
        createApp({ ...deps, logger: { ...deps.logger, warn: (msg, fields) => warns.push({ msg, fields }) } }),
    });
    const throttled = Object.assign(new Error("throttled"), { name: "ProvisionedThroughputExceededException" });
    mock.stores.feedback.submitGap = async (r) => {
      mock.stores.feedback.submissions.push(r);
      return { failed: throttled };
    };
    assert.equal((await send({ type: "gap", message: "Wanted: traces" })).status, 201);
    assert.equal(mock.feedback!.sent.length, 1);
    assert.equal(warns.length, 1);
    assert.equal(warns[0].msg, "feature gap day count failed");
    assert.equal(warns[0].fields?.reason, "ProvisionedThroughputExceededException");
  });

  it("a gap that carries a credential is refused and stored nowhere", async () => {
    const r = await send({ type: "gap", message: "hook https://discord.com/api/webhooks/123456789/" + "a".repeat(60) });
    assert.equal(r.status, 422);
    assert.equal(stored().length, 0);
  });

  it("refuses a team the caller is not in, and a missing bearer", async () => {
    assert.equal((await send({ type: "bug", message: "x" }, { team: "globex" })).status, 404);
    const res = await fetch(mock.url + "/v1/teams/acme/feedback", {
      method: "POST",
      body: JSON.stringify({ type: "bug", message: "x" }),
    });
    assert.equal(res.status, 401);
  });

  it("a failed notification still answers 201, keeps the submission and logs the id without the text", async () => {
    const notifier = new MemoryFeedbackNotifier();
    // A provider error that quotes the submission: its message must not reach the log.
    notifier.failWith = new Error("could not deliver 'private words' from acme");
    await start({ feedbackNotifier: notifier });
    const r = await send({ type: "bug", message: "private words" });
    assert.equal(r.status, 201);
    assert.equal(stored().length, 1);
    assert.equal(mock.errors.length, 1);
    assert.equal(mock.errors[0].msg, "feedback notification failed");
    assert.deepEqual(mock.errors[0].fields, { team: "acme", feedback_id: r.body.id, type: "bug", reason: "Error" });
    assert.ok(!JSON.stringify(mock.errors).includes("private words"));
  });

  it("an SNS publish refused with AuthorizationError (the boundary not yet applied) still stores and answers 201", async () => {
    const sent: PublishCommand[] = [];
    const sns = {
      send: async (cmd: PublishCommand) => {
        sent.push(cmd);
        throw new AuthorizationErrorException({
          message: "User is not authorized to perform SNS:Publish; message was: private words",
          $metadata: { httpStatusCode: 403, requestId: "0f3e2a6b-1c2d-4e5f-8a9b-0c1d2e3f4a5b" },
        });
      },
    } as unknown as SNSClient;
    await start({ feedbackNotifier: new SnsFeedbackNotifier(TOPIC, sns) });
    const r = await send({ type: "bug", message: "private words", context: { command: "dalmatian apply" } });
    assert.equal(r.status, 201);
    assert.equal(stored().length, 1);
    assert.equal(stored()[0].id, r.body.id);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].input.TopicArn, TOPIC);
    // The alarm's metric filter matches this msg (infra/feedback.tf).
    assert.equal(mock.errors.length, 1);
    assert.equal(mock.errors[0].msg, "feedback notification failed");
    assert.deepEqual(mock.errors[0].fields, {
      team: "acme",
      feedback_id: r.body.id,
      type: "bug",
      reason: "AuthorizationErrorException",
      http_status: 403,
      request_id: "0f3e2a6b-1c2d-4e5f-8a9b-0c1d2e3f4a5b",
    });
    assert.ok(!JSON.stringify(mock.errors).includes("private words"));
  });

  it("notifyFailure keeps only a name, status and request id that look like one", () => {
    assert.deepEqual(notifyFailure("a string"), { reason: "unknown" });
    assert.deepEqual(notifyFailure(null), { reason: "unknown" });
    const odd = Object.assign(new Error("x"), { name: "has spaces: private words", $metadata: { httpStatusCode: 9999, requestId: "a b" } });
    assert.deepEqual(notifyFailure(odd), { reason: "unknown" });
  });

  it("with no feedback topic configured, a submission is stored and answered 201", async () => {
    await start({ feedbackNotifier: null });
    assert.equal((await send({ type: "feature", message: "x" })).status, 201);
    assert.equal(stored().length, 1);
    assert.equal(mock.errors.length, 0);
  });

  it("the notification names the kind, team, sender and context, and quotes the message", () => {
    const r = {
      id: "f".repeat(32),
      team: "acme",
      type: "bug" as const,
      message: "apply hangs\nafter plan",
      context: { monitor: "Bridge paused", client: "dalmatian-cli" },
      submittedBy: "user_1",
      email: "dev@example.com",
      createdAt: Date.parse("2026-12-08T10:00:00Z"),
    };
    assert.equal(feedbackSubject(r), "[Dalmatian] Bug report from acme");
    const text = feedbackText(r);
    for (const part of [
      `Bug report ${r.id}`,
      "team: acme",
      "from: user_1 (dev@example.com)",
      "at: 2026-12-08T10:00:00.000Z",
      "monitor: Bridge paused",
      "client: dalmatian-cli",
      "\napply hangs\nafter plan\n",
    ]) {
      assert.ok(text.includes(part), part);
    }
    assert.ok(feedbackSubject({ ...r, team: "t".repeat(200) }).length <= 100);
    assert.equal(feedbackSubject({ ...r, type: "gap" }), "[Dalmatian] Feature gap from acme");
    const note = lastGapEmailNote("acme");
    assert.ok(feedbackText(r, note).includes(`\n\n${note}\n\n`));
    assert.ok(!feedbackText(r).includes(note));
  });
});
