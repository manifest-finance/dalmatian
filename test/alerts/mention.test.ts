// A CRITICAL alert is a page: its first post mentions @here. Nothing else mentions anyone.
import assert from "node:assert/strict";
import { discordAlert, discordResolvedNotice, slackAlert, slackRepeat } from "../../src/alerts/render.js";
import { alert } from "./support.js";

const fold = { count: 3, firstAt: "2026-12-01T12:00:00.000Z" } as Parameters<typeof slackRepeat>[1];

describe("mentions", () => {
  it("Discord: a CRITICAL alert mentions @here and allows only that", () => {
    const m = discordAlert(alert({ severity: "CRITICAL" }));
    assert.equal(m.content, "@here");
    assert.deepEqual(m.allowed_mentions, { parse: ["everyone"] });
  });

  it("Discord: HIGH, INFO, resolved and late messages mention nobody", () => {
    for (const m of [
      discordAlert(alert({ severity: "HIGH" })),
      discordAlert(alert({ severity: "INFO" })),
      discordAlert(alert({ severity: "CRITICAL", resolved: true })),
      discordAlert(alert({ severity: "CRITICAL" }), undefined, { late: true }),
      discordResolvedNotice(alert({ severity: "CRITICAL", resolved: true }), fold),
    ]) {
      assert.equal(m.content, "");
      assert.deepEqual(m.allowed_mentions, { parse: [] });
    }
  });

  it("Discord: on-chain text cannot add a mention to a CRITICAL alert", () => {
    const m = discordAlert(alert({ severity: "CRITICAL", summary: "@everyone <@123> look" }));
    assert.equal(m.content, "@here");
  });

  it("Slack: a CRITICAL alert mentions @here in its text and first block", () => {
    const m = slackAlert(alert({ severity: "CRITICAL" }));
    assert.match(m.text, /^<!here> /);
    assert.deepEqual(m.blocks?.[0], { type: "section", text: { type: "mrkdwn", text: "<!here>" } });
  });

  it("Slack: HIGH, resolved, late and repeat messages mention nobody", () => {
    for (const m of [
      slackAlert(alert({ severity: "HIGH" })),
      slackAlert(alert({ severity: "CRITICAL", resolved: true })),
      slackAlert(alert({ severity: "CRITICAL" }), { late: true }),
      slackRepeat(alert({ severity: "CRITICAL" }), fold),
    ]) {
      assert.doesNotMatch(JSON.stringify(m), /<!here>/);
    }
  });

  it("Slack: on-chain text cannot add a mention", () => {
    const m = slackAlert(alert({ severity: "CRITICAL", summary: "<!channel> look" }));
    assert.equal(JSON.stringify(m).match(/<!/g)?.length, 2, "only Dalmatian's own <!here> in text and block");
  });
});
