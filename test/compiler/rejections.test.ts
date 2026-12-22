// Engine rejection feedback (src/compiler/rejections.ts): attribution from the engine's error, the
// freshness guard, and what is remembered between versions.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compile } from "../../src/compiler/index.js";
import {
  attribute,
  attributeFirstError,
  carryForward,
  MAX_DETAIL,
  MAX_REJECTIONS,
  monitorFingerprint,
  rejectionDetail,
  rejectionEvidence,
  redactUrls,
  type EngineRejection,
} from "../../src/compiler/rejections.js";
import type { TeamRules } from "../../src/compiler/types.js";
import { parseEngineStatus, type EngineStatusFile } from "../../src/engine/status-file.js";
import { monitor } from "./helpers.js";

const NET = "ethereum_mainnet";
const GENERIC = "the engine refused to load the rules with it, for a reason the API does not show";
const NOW = Date.parse("2026-12-07T19:13:50Z");
// The engine's own wording.
const LIVE_ERROR =
  "monitor 'acme: USDC/USDT Uniswap v4 pool price outside band' has an invalid expression " +
  "'(sqrtPriceX96 < 79228162514264337593543950336 OR sqrtPriceX96 > 158456325028528675187087900672)': 'sqrtPriceX96' " +
  "is uint160: Type mismatch: Unsupported EVM parameter kind for comparison: uint160 (in the ABI this monitor " +
  "declares for 0x000000000004444c5dc75cb358380d2e3de08a90)";

const status = (patch: (f: any) => void = () => {}): EngineStatusFile => {
  const f: any = {
    schema: 1,
    written_at: "2026-12-07T19:13:47Z",
    started_at: "2026-12-03T21:18:41Z",
    engine_version: "1.7.0",
    rules: {
      active: { version: "v17", activated_at: "2026-12-04T09:57:16Z" },
      failing: {
        version: "v20",
        error: LIVE_ERROR,
        attempts: 15,
        first_failed_at: "2026-12-07T19:02:01Z",
        last_failed_at: "2026-12-07T19:13:17Z",
        next_retry_at: "2026-12-07T19:14:17Z",
      },
    },
    networks: { [NET]: { state: "watching", last_block: 1, last_block_at: "2026-12-07T19:13:25Z" } },
    monitors: [],
  };
  patch(f);
  return parseEngineStatus(JSON.stringify(f));
};

describe("engine rejections", () => {
  describe("attributing the engine's error", () => {
    const names = ["acme: A", "acme: B", "globex: Secret"];

    it("names the monitor the first error starts with", () => {
      assert.deepEqual(attributeFirstError("monitor 'acme: B' has an invalid expression 'x >': bad", names), [
        "acme: B",
      ]);
      assert.deepEqual(attributeFirstError(LIVE_ERROR, ["acme: USDC/USDT Uniswap v4 pool price outside band"]), [
        "acme: USDC/USDT Uniswap v4 pool price outside band",
      ]);
    });

    it("never reads past the first error, where any team can forge one", () => {
      // acme's own expression carries a fragment naming globex's monitor: only acme's monitor is charged.
      const forged = "monitor 'acme: A' has an invalid expression 'x == 1; monitor 'globex: Secret' has': bad";
      assert.deepEqual(attributeFirstError(forged, names), ["acme: A"]);
      // A second genuine error is left for the engine's next round.
      assert.deepEqual(
        attributeFirstError("monitor 'acme: A' uses network 'x', which...; monitor 'globex: Secret' has ...", names),
        ["acme: A"],
      );
    });

    it("attributes nothing to a directory-level error, a name not in the version, or a mid-string match", () => {
      assert.deepEqual(attributeFirstError("monitors: failed to parse monitors/acme_a.json", names), []);
      assert.deepEqual(attributeFirstError("monitor 'acme: Gone' has an invalid expression", names), []);
      assert.deepEqual(attributeFirstError("error: monitor 'acme: A' has an invalid expression", names), []);
      assert.deepEqual(attributeFirstError("monitor 'acme: A'has", names), [], "the quote must close the name");
    });

    it("keeps an ambiguous prefix within the one team the string starts with", () => {
      const tricky = ["acme: x", "acme: x' has an invalid expression 'y"];
      assert.deepEqual(
        attributeFirstError("monitor 'acme: x' has an invalid expression 'y' has an invalid expression 'z': e", tricky),
        ["acme: x", "acme: x' has an invalid expression 'y"],
      );
    });

    it("matches names as the engine writes them, with URL paths redacted, and keeps an alias within one team", () => {
      // The engine redacts the whole status file, names inside the error included (redact.rs).
      assert.equal(
        redactUrls("acme: see https://u:p@x.example:8545/v2/key?q=1 now"),
        "acme: see https://x.example:8545/<redacted> now",
      );
      assert.equal(redactUrls("(https://x.example/)"), "(https://x.example/)");
      assert.equal(redactUrls("wss://{{host}}/x"), "wss://<redacted>");
      const named = ["acme: docs https://x.example/a", "acme: docs https://x.example/b", "globex: B"];
      const error = "monitor 'acme: docs https://x.example/<redacted>' has an invalid expression 'x': bad";
      // Both of acme's names redact to what the engine wrote: both are acme's, so both are charged; globex never is.
      assert.deepEqual(attributeFirstError(error, named), [
        "acme: docs https://x.example/a",
        "acme: docs https://x.example/b",
      ]);
    });

    it("redacts exactly as the engine does, Unicode whitespace and case folding included (fixtures from its own code)", () => {
      // Generated by the engine's redact_urls itself (see the fixture's source). Rust's \s is Unicode White_Space: it
      // ends a URL at U+0085 but not at U+FEFF, the reverse of JavaScript's \s, and Rust's (?i) folds ſ and K into
      // the scheme and host classes.
      const { cases } = JSON.parse(readFileSync("test/fixtures/engine-redaction.json", "utf8")) as {
        cases: { name: string; redacted: string }[];
      };
      assert.ok(cases.some((c) => c.name.includes("\u0085")) && cases.some((c) => c.name.includes("\ufeff")));
      for (const c of cases) assert.equal(redactUrls(c.name), c.redacted, JSON.stringify(c.name));
      // A name with a URL followed by a Unicode space still matches the error the engine wrote for it.
      const name = "acme: feed https://rpc.example/v2/key\u0085note";
      const error = `monitor '${cases
        .find((c) => c.name === "Feed https://rpc.example/v2/key\u0085tail")!
        .redacted.replace("Feed", "acme: feed")
        .replace("tail", "note")}' has an invalid expression 'x': bad`;
      assert.deepEqual(attributeFirstError(error, [name, "globex: B"]), [name]);
    });

    describe("what the team is told", () => {
      const stored = monitor({ name: "A", expression: "a > 1" });
      const error = (rest: string) => `monitor 'acme: A' ${rest}`;

      it("quotes the engine's message for the monitor's own expression, nothing else of the string", () => {
        assert.equal(
          rejectionDetail(
            error("has an invalid expression 'a > 1': 'a' is uint160: unsupported; monitor 'globex: S' x"),
            "acme: A",
            1,
            stored,
          ),
          "its expression is invalid: 'a' is uint160: unsupported",
        );
        const tx = monitor({ name: "A", expression: null, transaction: { status: "any", expression: "value > 1" } });
        assert.equal(
          rejectionDetail(error("has an invalid expression 'value > 1': bad"), "acme: A", 1, tx),
          "its expression is invalid: bad",
        );
        assert.equal(
          rejectionDetail(
            error("uses network 'base', which this service does not watch (networks are fixed at startup)"),
            "acme: A",
            1,
            stored,
          ),
          "the engine does not watch network ethereum_mainnet",
        );
      });

      it("bounds the string at the first '; ' before reading anything, so a name or expression holding one fails closed", () => {
        // A name holding "; " ends the first fragment inside the name: nothing is quoted.
        const semi = monitor({ name: "A; monitor 'globex: S' has an invalid expression 'z'", expression: "a > 1" });
        assert.equal(
          rejectionDetail(
            "monitor 'acme: A; monitor 'globex: S' has an invalid expression 'z': secret of globex",
            "acme: A; monitor 'globex: S' has an invalid expression 'z'",
            1,
            semi,
          ),
          GENERIC,
        );
        // An expression holding "; " never matches the stored one in the bounded fragment.
        const split = monitor({ name: "A", expression: "a > 1; b" });
        assert.equal(
          rejectionDetail(error("has an invalid expression 'a > 1; b': nope"), "acme: A", 1, split),
          GENERIC,
        );
      });

      it("says nothing of the text when the match is ambiguous, the expression is not the monitor's, or the form is unknown", () => {
        assert.equal(rejectionDetail(error("has an invalid expression 'a > 1': bad"), "acme: A", 2, stored), GENERIC);
        assert.equal(rejectionDetail(error("has an invalid expression 'other': bad"), "acme: A", 1, stored), GENERIC);
        assert.equal(rejectionDetail(error("does something new: details"), "acme: A", 1, stored), GENERIC);
        assert.equal(
          rejectionDetail("monitor 'acme: B' has an invalid expression 'a > 1': x", "acme: A", 1, stored),
          GENERIC,
        );
      });

      it("keeps only a short printable message without URLs", () => {
        const bare = "its expression is invalid";
        assert.equal(
          rejectionDetail(
            error("has an invalid expression 'a > 1': see https://x.example/<redacted>"),
            "acme: A",
            1,
            stored,
          ),
          bare,
        );
        assert.equal(
          rejectionDetail(error("has an invalid expression 'a > 1': tab\there"), "acme: A", 1, stored),
          bare,
        );
        assert.equal(
          rejectionDetail(
            error(`has an invalid expression 'a > 1': ${"x".repeat(MAX_DETAIL + 1)}`),
            "acme: A",
            1,
            stored,
          ),
          bare,
        );
      });
    });
  });

  describe("fresh evidence only", () => {
    it("uses a fresh status failing the version CURRENT names, that the engine does not run", () => {
      const e = rejectionEvidence(status(), "v20", NOW, 180);
      assert.equal(e.usable, true);
    });

    it("ignores no status, a stale one, no failure, an older version and one already active", () => {
      const why = (s: EngineStatusFile | null, current: string | null, now = NOW) => {
        const e = rejectionEvidence(s, current, now, 180);
        return e.usable ? "usable" : e.why;
      };
      assert.equal(why(null, "v20"), "no_status");
      assert.equal(why(status(), "v20", NOW + 181_000), "stale");
      assert.equal(
        why(
          status((f) => (f.rules.failing = null)),
          "v20",
        ),
        "not_failing",
      );
      assert.equal(why(status(), "v21"), "not_current", "the compiler has published since");
      assert.equal(why(status(), null), "not_current");
      assert.equal(
        why(
          status((f) => (f.rules.active.version = "v20")),
          "v20",
        ),
        "already_active",
      );
      assert.equal(
        why(
          status((f) => (f.rules.active.version = "v21")),
          "v20",
        ),
        "already_active",
      );
    });
  });

  describe("remembering", () => {
    const bad = monitor({ name: "Bad" });
    const teams: TeamRules[] = [{ slug: "acme", id: "acme", monitors: [bad, monitor({ name: "Good" })] }];
    const remembered: EngineRejection = {
      team: "acme",
      monitor: "Bad",
      fingerprint: monitorFingerprint(bad),
      engineVersion: "1.7.0",
      rulesVersion: "v20",
      since: "2026-12-07T19:02:01Z",
      detail: "has an invalid expression",
    };

    it("keeps a rejection while the monitor is unchanged, whatever the engine now says", () => {
      assert.deepEqual(carryForward([remembered], teams, NET, "1.7.0"), { kept: [remembered], dropped: [] });
      assert.deepEqual(carryForward([remembered], teams, NET, null).kept, [remembered], "no fresh status: keep");
      // Matched as the engine matches names: trimmed, any case.
      assert.equal(carryForward([{ ...remembered, monitor: " bad " }], teams, NET, "1.7.0").kept.length, 1);
    });

    it("drops it, so the monitor is tried again, when the team changes or removes it or the engine is upgraded", () => {
      const why = (t: TeamRules[], engine: string | null) =>
        carryForward([remembered], t, NET, engine).dropped.map((d) => d.why);
      const edit = (m: object) => [{ ...teams[0], monitors: [{ ...bad, ...m }] }];
      assert.deepEqual(why(edit({ expression: "x > 1" }), "1.7.0"), ["monitor_changed"]);
      assert.deepEqual(why(edit({ enabled: false }), "1.7.0"), ["monitor_changed"], "pausing and resuming retries it");
      assert.deepEqual(why(edit({ network: "base" }), "1.7.0"), ["monitor_gone"]);
      assert.deepEqual(why([{ ...teams[0], monitors: [] }], "1.7.0"), ["monitor_gone"]);
      assert.deepEqual(why([], "1.7.0"), ["monitor_gone"]);
      assert.deepEqual(why(teams, "1.8.0"), ["engine_upgraded"]);
    });

    it("adds only a monitor whose current definition is the one the engine refused, and stops at the cap", () => {
      const evidence = rejectionEvidence(
        status((f) => {
          f.rules.failing.version = "v1";
          f.rules.active.version = "boot";
          f.rules.failing.error = "monitor 'acme: Bad' has an invalid expression 'x': nope";
        }),
        "v1",
        NOW,
        180,
      );
      assert.ok(evidence.usable);
      const published = compile(teams, NET).snapshot.files;
      const compiled = compile(teams, NET, { previousVersion: "v1" }).snapshot;
      const found = attribute(evidence, published, compiled, teams, 0);
      assert.deepEqual(
        found.added.map((r) => [r.team, r.monitor, r.rulesVersion, r.engineVersion, r.detail]),
        [["acme", "Bad", "v1", "1.7.0", GENERIC]],
      );
      assert.equal(found.unattributed, false);

      // The team changed Bad after v1 went out: the engine gets to judge the change instead.
      const edited: TeamRules[] = [{ ...teams[0], monitors: [{ ...bad, events: ["event Paused(address who)"] }] }];
      const later = attribute(evidence, published, compile(edited, NET, { previousVersion: "v1" }).snapshot, edited, 0);
      assert.deepEqual(later, { added: [], changed: ["acme: Bad"], unattributed: false });

      assert.equal(attribute(evidence, published, compiled, teams, MAX_REJECTIONS).unattributed, true);
    });
  });
});
