// Test alerts: every channel type's message is marked as a test, says no on-chain event happened, mentions
// no one, and treats the team's names as text.
import assert from "node:assert/strict";
import {
  discordTestAlert,
  slackTestAlert,
  TEST_TX_HASH,
  testAlertSummary,
  webhookTestPayload,
  type TestAlert,
} from "../../src/alerts/render.js";

const base: TestAlert = {
  id: "0123456789abcdef0123456789abcdef",
  team: "acme",
  channel: "ops",
  network: "ethereum_mainnet",
  at: "2026-12-21T10:00:00.000Z",
};

describe("test alert rendering", () => {
  it("Discord: the title starts with Test alert, the text says no event happened, and nobody is mentioned", () => {
    for (const t of [base, { ...base, monitor: "Big transfer" }]) {
      const m = discordTestAlert(t);
      assert.ok(m.embeds[0].title.startsWith("Test alert · "), m.embeds[0].title);
      assert.equal(m.embeds[0].title, `Test alert · ${t.monitor ?? "ops"}`);
      assert.match(m.embeds[0].description!, /No on-chain event happened/);
      assert.equal(m.content, "");
      assert.deepEqual(m.allowed_mentions, { parse: [] });
      assert.equal(m.embeds[0].timestamp, base.at);
    }
  });

  it("Discord: names are escaped as text, so they cannot format or link", () => {
    const m = discordTestAlert({ ...base, channel: "ops", monitor: "[click](https://evil.example) *x*" });
    assert.ok(!m.embeds[0].description!.includes("[click](https://evil.example)"));
    assert.ok(m.embeds[0].fields!.some((f) => f.name === "Monitor" && f.value.includes("\\[click\\]")));
  });

  it("Slack: marked as a test in the fallback text and the block, with no mention and no formatting", () => {
    const m = slackTestAlert({ ...base, monitor: "<!channel> Big transfer" });
    assert.ok(m.text.startsWith("Test alert · "), m.text);
    assert.ok(!m.text.includes("<!channel>"));
    assert.ok(!m.text.includes("<!here>"));
    assert.equal(m.mrkdwn, false);
    assert.match(JSON.stringify(m.blocks), /No on-chain event happened/);
  });

  it("webhook: the usual payload, INFO, with test: true and no transaction", () => {
    const p = webhookTestPayload(base);
    assert.equal(p.test, true);
    assert.equal(p.type, "dalmatian.alert");
    assert.equal(p.event, "alert");
    assert.equal(p.severity, "INFO");
    assert.equal(p.tx_hash, TEST_TX_HASH);
    assert.equal(p.monitor, "ops");
    assert.equal(p.id, base.id);
    assert.equal(p.summary, testAlertSummary(base));
    assert.equal(p.explorer_url, undefined);
    assert.equal(webhookTestPayload({ ...base, monitor: "Big transfer" }).monitor, "Big transfer");
  });
});
