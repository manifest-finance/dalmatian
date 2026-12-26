// What every team store must do for the test alert counter (TeamStore.takeTestSend); run against the memory
// store and DynamoDB Local. Each test counts for teams of its own, so the stores may be shared.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { TEST_SEND_WINDOW_MS, type Stores } from "../../src/store/types.js";

export function testSendStoreTests(stores: () => Stores) {
  const team = () => `ts-${randomBytes(4).toString("hex")}`;
  // The start of a window, with room inside it.
  const window = Math.floor(Date.now() / TEST_SEND_WINDOW_MS) * TEST_SEND_WINDOW_MS;
  const take = (slug: string, at: number) => stores().teams.takeTestSend(slug, at, 5);

  it("allows five sends in a window and refuses the sixth, also at the window's last millisecond", async () => {
    const slug = team();
    for (let i = 0; i < 5; i++) assert.equal(await take(slug, window + i * 1000), true, `send ${i + 1}`);
    assert.equal(await take(slug, window + 30_000), false);
    assert.equal(await take(slug, window + TEST_SEND_WINDOW_MS - 1), false, "a refusal counts nothing");
  });

  it("starts again in the next window", async () => {
    const slug = team();
    for (let i = 0; i < 5; i++) assert.equal(await take(slug, window), true);
    assert.equal(await take(slug, window), false);
    for (let i = 0; i < 5; i++) assert.equal(await take(slug, window + TEST_SEND_WINDOW_MS), true, `send ${i + 1}`);
    assert.equal(await take(slug, window + TEST_SEND_WINDOW_MS), false);
  });

  it("counts each team on its own", async () => {
    const [a, b] = [team(), team()];
    for (let i = 0; i < 5; i++) assert.equal(await take(a, window), true);
    assert.equal(await take(a, window), false);
    assert.equal(await take(b, window), true);
  });

  it("lets exactly five of eight concurrent sends through", async () => {
    const slug = team();
    const results = await Promise.all(Array.from({ length: 8 }, () => take(slug, window)));
    assert.equal(results.filter(Boolean).length, 5);
  });
}
