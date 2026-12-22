// The fixed shape of an unclaimed team and the per-IP sign-up window (a UTC day unless configured).
import assert from "node:assert/strict";
import {
  CLAIM_MS,
  DEFAULT_SIGNUP_WINDOW_MS,
  DEFAULT_SIGNUPS_PER_ADDRESS,
  DELETE_MS,
  isExpired,
  newUnclaimedTeam,
  signupWindow,
  UNCLAIMED_SLUG,
} from "../../src/domain/unclaimed.js";

describe("unclaimed domain", () => {
  it("a new unclaimed team has the fixed shape", () => {
    const t = newUnclaimedTeam(1_000);
    assert.match(t.slug, /^a-[0-9a-f]{32}$/);
    assert.match(t.slug, UNCLAIMED_SLUG, "POST /v1/teams reserves exactly this shape");
    assert.deepEqual(
      { ...t, slug: "" },
      {
        slug: "",
        name: "Unclaimed",
        plan: "unclaimed",
        limit: 3,
        claimBy: 1_000 + CLAIM_MS,
        deleteAt: 1_000 + DELETE_MS,
      },
    );
    assert.notEqual(newUnclaimedTeam(1_000).slug, t.slug);
  });

  it("by default allows 3 sign-ups per IP per UTC day", () => {
    assert.equal(DEFAULT_SIGNUPS_PER_ADDRESS, 3);
    assert.equal(DEFAULT_SIGNUP_WINDOW_MS, 86_400_000);
  });

  it("the default sign-up window is per IP and per UTC day", () => {
    const day = Date.UTC(2026, 11, 11);
    const a = signupWindow("203.0.113.7", day);
    assert.equal(a.key, signupWindow("203.0.113.7", day + 86_400_000 - 1).key, "the last millisecond of the day");
    assert.equal(a.key, signupWindow("203.0.113.7", day, 86_400_000).key, "the default is a day");
    assert.notEqual(a.key, signupWindow("203.0.113.7", day - 1).key, "the day before");
    assert.notEqual(a.key, signupWindow("203.0.113.7", day + 86_400_000).key, "the next day");
    assert.notEqual(a.key, signupWindow("203.0.113.8", day).key);
    assert.ok(!a.key.includes("203.0.113.7"));
    assert.equal(a.expiresAt, (day + 2 * 86_400_000) / 1000, "one window after the window ends");
  });

  it("a configured window rolls over at its own edges and never shares a counter with another length", () => {
    const hour = 3_600_000;
    const a = signupWindow("203.0.113.7", hour * 5 + 1, hour);
    assert.equal(a.key, signupWindow("203.0.113.7", hour * 6 - 1, hour).key);
    assert.notEqual(a.key, signupWindow("203.0.113.7", hour * 6, hour).key);
    assert.equal(a.expiresAt, (hour * 7) / 1000);
    // Window 5 of an hour and window 5 of a day are different counters.
    assert.notEqual(a.key, signupWindow("203.0.113.7", 86_400_000 * 5 + 1).key);
  });

  it("expires at delete_at exactly, not a millisecond before", () => {
    const t = newUnclaimedTeam(1_000);
    assert.equal(isExpired(t, t.deleteAt - 1), false);
    assert.equal(isExpired(t, t.deleteAt), true);
    assert.equal(isExpired({ plan: "personal", deleteAt: 1 }, 2), false);
  });
});
