// Repeat and resolve semantics per channel type (render.ts has the table).
import assert from "node:assert/strict";
import { FOLD_WINDOW_MS, foldKey } from "../../src/alerts/state.js";
import { DISCORD_A, HOOK_A, SLACK_A, TX, alert, harness, json, ok, sqsEvent } from "./support.js";

const teams = {
  acme: {
    channels: {
      ops: { type: "discord" as const, url: DISCORD_A },
      eng: { type: "slack" as const, url: SLACK_A },
      siem: { type: "webhook" as const, url: HOOK_A },
    },
    monitors: { "big-transfer": ["ops", "eng", "siem"], other: ["ops"] },
  },
};
const fire = (n: number, extra = {}) => alert({ tx_hash: TX(n), ...extra });
const discordOnly = { acme: { ...teams.acme, monitors: { "big-transfer": ["ops"] } } };
const KEY = foldKey("acme", "ops", "big-transfer");
const note = (body: { embeds: { fields?: { name: string; value: string }[] }[] }) =>
  body.embeds[0].fields?.find((f) => f.name === "Note")?.value;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe("folding and resolves", () => {
  it("Discord: the first alert posts, repeats edit that message with the count", async () => {
    const h = await harness({ teams });
    h.http.discordOk(DISCORD_A).route(SLACK_A, ok).route(HOOK_A, ok);
    await h.router(sqsEvent(fire(1), fire(2), fire(3)));
    const d = h.http.to(DISCORD_A);
    assert.deepEqual(
      d.map((c) => c.method),
      ["POST", "PATCH", "PATCH"],
    );
    assert.ok(d[2].url.endsWith("/messages/msg1"));
    const fired = d[2].body.embeds[0].fields.find((f: { name: string }) => f.name === "Fired");
    assert.match(fired.value, /^3 times since/);
    assert.deepEqual(d[2].body.allowed_mentions, { parse: [] });
  });

  it("Discord: a repeat whose message was deleted posts a replacement and folds into it", async () => {
    const h = await harness({ teams: { acme: { ...teams.acme, monitors: { "big-transfer": ["ops"] } } } });
    let ids = 0;
    h.http.route(DISCORD_A, (c) => {
      if (c.method === "POST") return json(200, { id: `m${++ids}` });
      return c.url.includes("/messages/m1") ? json(404, { message: "Unknown Message" }) : json(200, {});
    });
    await h.router(sqsEvent(fire(1), fire(2), fire(3)));
    assert.deepEqual(
      h.http.to(DISCORD_A).map((c) => `${c.method} ${c.url.split("/").pop()}`),
      ["POST acme-token?wait=true", "PATCH m1", "POST acme-token?wait=true", "PATCH m2"],
    );
  });

  it("Discord: a replacement whose burst pointer write failed repoints the burst on retry, without posting again", async () => {
    const h = await harness({ teams: discordOnly });
    let ids = 0;
    h.http.route(DISCORD_A, (c) => {
      if (c.method === "POST") return json(200, { id: `m${++ids}` });
      return c.url.includes("/messages/m1") ? json(404, { message: "Unknown Message" }) : json(200, {});
    });
    const setFoldMessage = h.state.setFoldMessage.bind(h.state);
    let failed = false;
    h.state.setFoldMessage = async (key, generation, messageId, replacing) => {
      if (replacing !== undefined && !failed) {
        failed = true;
        throw new Error("DynamoDB unavailable");
      }
      return setFoldMessage(key, generation, messageId, replacing);
    };
    await h.router(sqsEvent(fire(1), fire(2)));
    assert.equal(h.retry.sent.length, 1, "the pointer write failed after the replacement posted");
    await h.runRetries();
    assert.equal((await h.state.getFold(KEY))?.messageId, "m2", "the retry repointed the burst");
    await h.router(sqsEvent(fire(3)));
    assert.deepEqual(
      h.http.to(DISCORD_A).map((c) => `${c.method} ${c.url.split("/").pop()}`),
      ["POST acme-token?wait=true", "PATCH m1", "POST acme-token?wait=true", "PATCH m2"],
    );
  });

  it("Discord: separate monitors fold separately", async () => {
    const h = await harness({ teams });
    h.http.discordOk(DISCORD_A).route(SLACK_A, ok).route(HOOK_A, ok);
    await h.router(sqsEvent(fire(1), fire(2, { monitor: "other" })));
    assert.deepEqual(
      h.http.to(DISCORD_A).map((c) => c.method),
      ["POST", "POST"],
    );
  });

  it("Slack: repeats post a line referencing the first, at counts 2, 4, 8", async () => {
    const h = await harness({ teams });
    h.http.discordOk(DISCORD_A).route(SLACK_A, ok).route(HOOK_A, ok);
    await h.router(sqsEvent(...Array.from({ length: 9 }, (_, i) => fire(i + 1))));
    const s = h.http.to(SLACK_A).map((c) => c.body.text as string);
    assert.equal(s.length, 4);
    assert.match(s[0], /HIGH · big-transfer Transfer/);
    assert.match(s[1], /has fired 2 times since .*first alert above/);
    assert.match(s[2], /has fired 4 times/);
    assert.match(s[3], /has fired 8 times/);
    assert.equal(h.historyOf("acme").length, 9, "history keeps every alert");
  });

  it("Slack: mentions in envelope text are escaped", async () => {
    const h = await harness({ teams });
    h.http.discordOk(DISCORD_A).route(SLACK_A, ok).route(HOOK_A, ok);
    await h.router(sqsEvent(fire(1, { summary: "<!channel> & <@U123>" })));
    const text = h.http.to(SLACK_A)[0].body.text as string;
    assert.ok(!text.includes("<!channel>"));
    assert.ok(text.includes("&lt;!channel&gt; &amp; &lt;@U123&gt;"));
  });

  it("Webhook: every alert is posted, repeats carry the burst's first id and count", async () => {
    const h = await harness({ teams });
    h.http.discordOk(DISCORD_A).route(SLACK_A, ok).route(HOOK_A, ok);
    await h.router(sqsEvent(fire(1), fire(2), fire(3)));
    const w = h.http.to(HOOK_A).map((c) => c.body);
    assert.equal(w.length, 3);
    assert.deepEqual(
      w.map((p) => p.burst.count),
      [1, 2, 3],
    );
    assert.ok(w.every((p) => p.burst.first_alert_id === w[0].id));
    assert.equal(h.http.to(HOOK_A)[2].headers["x-dalmatian-event-id"], w[2].id);
  });

  it("a gap longer than the fold window opens a new burst", async () => {
    let now = Date.parse("2026-12-01T12:00:00Z");
    const h = await harness({ teams, now: () => now });
    h.http.discordOk(DISCORD_A).route(SLACK_A, ok).route(HOOK_A, ok);
    await h.router(sqsEvent(fire(1)));
    now += FOLD_WINDOW_MS + 1000;
    await h.router(sqsEvent(fire(2)));
    assert.deepEqual(
      h.http.to(DISCORD_A).map((c) => c.method),
      ["POST", "POST"],
    );
    assert.equal(h.http.to(HOOK_A)[1].body.burst.count, 1);
  });

  it("a retried repeat does not count itself twice", async () => {
    const h = await harness({ teams: { acme: { ...teams.acme, monitors: { "big-transfer": ["siem"] } } } });
    h.http.route(HOOK_A, (_c, n) => (n === 2 ? json(500, {}) : ok()));
    await h.router(sqsEvent(fire(1), fire(2)));
    await h.runRetries();
    await h.router(sqsEvent(fire(3)));
    assert.deepEqual(
      h.http.to(HOOK_A).map((c) => c.body.burst.count),
      [1, 2, 2, 3],
    );
  });

  describe("resolve", () => {
    it("Discord edits the burst message to resolved, then posts a notice; the next firing opens a new burst", async () => {
      const h = await harness({ teams });
      h.http.discordOk(DISCORD_A).route(SLACK_A, ok).route(HOOK_A, ok);
      await h.router(
        sqsEvent(
          fire(1),
          fire(2),
          fire(3, { resolved: true, summary: "Back to normal" }),
          fire(4, { occurred_at: "2026-12-01T12:01:00.000Z" }),
        ),
      );
      const d = h.http.to(DISCORD_A);
      assert.deepEqual(
        d.map((c) => c.method),
        ["POST", "PATCH", "PATCH", "POST", "POST"],
      );
      assert.match(d[2].body.embeds[0].title, /RESOLVED/);
      assert.match(d[3].body.embeds[0].description, /Fired 2 times/);
      assert.doesNotMatch(d[4].body.embeds[0].title, /RESOLVED/);
    });

    it("Slack posts a resolved line naming the burst; webhook posts event resolved referencing the first alert", async () => {
      const h = await harness({ teams });
      h.http.discordOk(DISCORD_A).route(SLACK_A, ok).route(HOOK_A, ok);
      await h.router(sqsEvent(fire(1), fire(2), fire(3, { resolved: true, summary: "Back to normal" })));
      const s = h.http.to(SLACK_A).map((c) => c.body.text as string);
      assert.match(s.at(-1)!, /RESOLVED · big-transfer Back to normal Closes the burst that began .* \(2 alerts\)/);
      const w = h.http.to(HOOK_A).map((c) => c.body);
      assert.equal(w.at(-1).event, "resolved");
      assert.equal(w.at(-1).resolves, w[0].id);
      assert.equal(w.at(-1).burst, undefined);
    });

    it("an older resolve leaves a newer burst alone", async () => {
      const h = await harness({ teams });
      h.http.discordOk(DISCORD_A).route(SLACK_A, ok).route(HOOK_A, ok);
      await h.router(
        sqsEvent(
          fire(1, { occurred_at: "2026-12-01T12:05:00Z" }),
          fire(2, { resolved: true, occurred_at: "2026-12-01T12:00:00Z" }),
        ),
      );
      assert.deepEqual(
        h.http.to(DISCORD_A).map((c) => c.method),
        ["POST"],
        "no edit, no notice",
      );
      assert.equal(h.http.to(SLACK_A).length, 1);
      const w = h.http.to(HOOK_A).map((c) => c.body);
      assert.equal(w[1].event, "resolved");
      assert.equal(w[1].resolves, undefined);
      assert.equal((await h.state.getFold(foldKey("acme", "ops", "big-transfer")))?.count, 1, "the burst stays open");
    });

    it("a firing that occurred before an already-delivered resolve is late and reopens nothing", async () => {
      const h = await harness({ teams });
      h.http.discordOk(DISCORD_A).route(SLACK_A, ok).route(HOOK_A, ok);
      await h.router(
        sqsEvent(
          fire(1, { resolved: true, occurred_at: "2026-12-01T12:05:00Z" }),
          fire(2, { occurred_at: "2026-12-01T12:00:00Z" }),
        ),
      );
      const late = h.http.to(DISCORD_A)[1].body.embeds[0];
      assert.match(late.fields.find((f: { name: string }) => f.name === "Note").value, /after this monitor resolved/);
      assert.equal(h.http.to(HOOK_A)[1].body.late, true);
      assert.equal(h.http.to(HOOK_A)[1].body.burst, undefined);
      assert.match(JSON.stringify(h.http.to(SLACK_A)[1].body.blocks), /after this monitor resolved/);
      assert.equal(await h.state.getFold(foldKey("acme", "ops", "big-transfer")), undefined);
      await h.router(sqsEvent(fire(3, { occurred_at: "2026-12-01T12:06:00Z" })));
      assert.equal(h.http.to(HOOK_A)[2].body.burst.count, 1, "a later firing opens a new burst");
      assert.equal(h.http.to(HOOK_A)[2].body.late, undefined);
    });

    it("an earlier firing arriving while a resolve's requests run is late and leaves nothing open", async () => {
      const h = await harness({ teams: discordOnly });
      const gate = deferred();
      let ids = 0;
      h.http.route(DISCORD_A, async () => {
        if (++ids === 1) await gate.promise;
        return json(200, { id: `m${ids}` });
      });
      const resolving = h.router(sqsEvent(fire(1, { resolved: true, occurred_at: "2026-12-01T12:05:00Z" })));
      await new Promise((r) => setTimeout(r, 10));
      await h.router(sqsEvent(fire(2, { occurred_at: "2026-12-01T12:00:00Z" })));
      gate.resolve();
      assert.deepEqual((await resolving).batchItemFailures, []);
      await h.router(sqsEvent(fire(3, { occurred_at: "2026-12-01T12:01:00Z" })));
      const posts = h.http.to(DISCORD_A);
      assert.equal(posts.length, 3);
      assert.equal(posts.filter((c) => /after this monitor resolved/.test(note(c.body) ?? "")).length, 2);
      assert.equal(await h.state.getFold(KEY), undefined, "no burst was opened by an earlier firing");
    });

    it("an earlier firing arriving after a newer burst opened is late and never edits the newer burst", async () => {
      const h = await harness({ teams: discordOnly });
      h.http.discordOk(DISCORD_A);
      await h.router(sqsEvent(fire(1, { resolved: true, occurred_at: "2026-12-01T12:05:00Z" })));
      await h.router(sqsEvent(fire(2, { occurred_at: "2026-12-01T12:06:00Z" })));
      await h.router(sqsEvent(fire(3, { occurred_at: "2026-12-01T12:00:00Z" })));
      const d = h.http.to(DISCORD_A);
      assert.deepEqual(
        d.map((c) => c.method),
        ["POST", "POST", "POST"],
        "no edit",
      );
      assert.match(note(d[2].body) ?? "", /after this monitor resolved/);
      assert.equal((await h.state.getFold(KEY))?.count, 1, "the newer burst did not count it");
    });

    it("a repeat retried after its burst closed never edits the newer burst", async () => {
      const h = await harness({ teams: discordOnly });
      let ids = 0;
      let patches = 0;
      h.http.route(DISCORD_A, (c) => {
        if (c.method === "POST") return json(200, { id: `m${++ids}` });
        return ++patches === 1 ? json(503, {}) : json(200, {});
      });
      await h.router(sqsEvent(fire(1), fire(2)));
      assert.equal(h.retry.sent.length, 1, "the repeat's edit failed");
      await h.router(sqsEvent(fire(3, { resolved: true, occurred_at: "2026-12-01T12:00:30Z" })));
      await h.router(sqsEvent(fire(4, { occurred_at: "2026-12-01T12:01:00Z" })));
      const g2 = await h.state.getFold(foldKey("acme", "ops", "big-transfer"));
      assert.equal(g2?.messageId, "m3");
      await h.runRetries();
      const calls = h.http.to(DISCORD_A).map((c) => `${c.method} ${c.url.split("/").pop()}`);
      assert.deepEqual(calls, [
        "POST acme-token?wait=true",
        "PATCH m1",
        "PATCH m1",
        "POST acme-token?wait=true",
        "POST acme-token?wait=true",
        "POST acme-token?wait=true",
      ]);
      assert.equal((await h.state.getFold(foldKey("acme", "ops", "big-transfer")))?.messageId, "m3");
    });

    it("a resolve retried after a newer burst opened never closes it", async () => {
      let now = Date.parse("2026-12-01T12:00:00Z");
      const h = await harness({ teams: discordOnly, now: () => now });
      let ids = 0;
      let failNotice = true;
      h.http.route(DISCORD_A, (c) => {
        if (c.method === "PATCH") return json(200, {});
        if (ids === 1 && failNotice) {
          failNotice = false;
          return json(503, {});
        }
        return json(200, { id: `m${++ids}` });
      });
      await h.router(sqsEvent(fire(1)));
      await h.router(sqsEvent(fire(2, { resolved: true, occurred_at: "2026-12-01T12:00:30Z" })));
      assert.equal(h.retry.sent.length, 1, "the notice failed after the edit");
      now += FOLD_WINDOW_MS + 1000;
      await h.router(sqsEvent(fire(3, { occurred_at: "2026-12-01T12:06:00Z" })));
      const g2 = (await h.state.getFold(foldKey("acme", "ops", "big-transfer")))!;
      await h.runRetries();
      const calls = h.http.to(DISCORD_A).map((c) => `${c.method} ${c.url.split("/").pop()}`);
      assert.deepEqual(calls, [
        "POST acme-token?wait=true",
        "PATCH m1",
        "POST acme-token?wait=true",
        "POST acme-token?wait=true",
        "POST acme-token?wait=true",
      ]);
      assert.match(
        h.http.to(DISCORD_A)[4].body.embeds[0].description,
        /Fired 1 time/,
        "the notice names its own burst",
      );
      assert.deepEqual(await h.state.getFold(foldKey("acme", "ops", "big-transfer")), g2, "the newer burst is open");
    });

    it("an opener retried after a repeat posted the burst message edits it instead of posting again", async () => {
      const h = await harness({ teams: discordOnly });
      let posts = 0;
      h.http.route(DISCORD_A, (c) => {
        if (c.method === "PATCH") return json(200, {});
        return ++posts === 1 ? json(503, {}) : json(200, { id: `m${posts}` });
      });
      await h.router(sqsEvent(fire(1), fire(2)));
      await h.runRetries();
      assert.deepEqual(
        h.http.to(DISCORD_A).map((c) => `${c.method} ${c.url.split("/").pop()}`),
        ["POST acme-token?wait=true", "POST acme-token?wait=true", "PATCH m2"],
      );
    });

    it("a resolve with no open burst is posted on its own", async () => {
      const h = await harness({ teams });
      h.http.discordOk(DISCORD_A).route(SLACK_A, ok).route(HOOK_A, ok);
      await h.router(sqsEvent(fire(1, { resolved: true })));
      assert.deepEqual(
        h.http.to(DISCORD_A).map((c) => c.method),
        ["POST"],
      );
      assert.equal(h.http.to(HOOK_A)[0].body.resolves, undefined);
      assert.doesNotMatch(h.http.to(SLACK_A)[0].body.text, /Closes the burst/);
    });
  });
});

describe("Discord rendering limits", () => {
  it("keeps a maximal envelope under Discord's 6000-character embed total", async () => {
    const { discordAlert } = await import("../../src/alerts/render.js");
    const e = alert({
      monitor: "m".repeat(128),
      summary: "s".repeat(2000),
      fields: Array.from({ length: 20 }, (_, i) => ({ name: `${i}`.padEnd(128, "n"), value: "v".repeat(1024) })),
    });
    const embed = discordAlert(e, {
      generation: "g",
      firstAlertId: "a",
      firstAt: "2026-12-01T12:00:00Z",
      count: 9,
      lastAt: "x",
    }).embeds[0];
    const total =
      embed.title.length +
      (embed.description ?? "").length +
      (embed.footer?.text ?? "").length +
      (embed.fields ?? []).reduce((n, f) => n + f.name.length + f.value.length, 0);
    assert.ok(total <= 6000, `embed total ${total}`);
    assert.ok((embed.fields ?? []).length <= 25);
    assert.match(embed.fields!.at(-1)!.value, /more fields in Dalmatian/);
  });
});

describe("Discord rendering of untrusted text", () => {
  it("escapes markdown in the summary and fields; the only link is Dalmatian's explorer link", async () => {
    const { discordAlert } = await import("../../src/alerts/render.js");
    const embed = discordAlert(
      alert({
        summary: "Token [USDC](https://phish.example) moved",
        fields: [{ name: "memo", value: "[x](https://phish.example)" }],
      }),
    ).embeds[0];
    assert.ok(embed.description!.includes("\\[USDC\\]\\(https://phish.example\\)"));
    assert.ok(embed.fields!.at(-1)!.value.startsWith("\\[x\\]"));
    assert.equal(embed.url, `https://etherscan.io/tx/${alert().tx_hash}`);
  });
});
