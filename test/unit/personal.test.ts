import assert from "node:assert/strict";
import { MAX_TEAM_SLUG_LENGTH, TEAM_SLUG } from "../../src/domain/limits.js";
import { personalSlug, personalTeam } from "../../src/domain/personal.js";

describe("personal team helpers", () => {
  it("derives a valid slug that differs for ids differing in case or punctuation", () => {
    const ids = ["user_01HZX", "USER_01HZX", "user-01hzx", "ü ser/1", ""];
    const slugs = ids.map(personalSlug);
    for (const s of slugs) {
      assert.match(s, /^u-[0-9a-f]{32}$/);
      assert.match(s, TEAM_SLUG);
      assert.ok(s.length <= MAX_TEAM_SLUG_LENGTH);
    }
    assert.equal(new Set(slugs).size, ids.length);
    assert.equal(personalSlug("user_1"), personalSlug("user_1"));
  });

  it("the empty personal team has the fixed fields", () => {
    assert.deepEqual(personalTeam("user_1"), {
      slug: personalSlug("user_1"),
      name: "Personal",
      plan: "personal",
      limit: 10,
      revision: 0,
      monitors: [],
      channels: [],
    });
  });
});
