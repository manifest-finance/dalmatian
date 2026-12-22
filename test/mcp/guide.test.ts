import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { startMcpServer } from "../support/mcp.js";

it("get_guide returns the rules, the pattern catalog and the live schema without checks", async () => {
  const s = await startMcpServer();
  try {
    const { body } = await s.rpc("tools/call", { name: "get_guide", arguments: {} });
    const text: string = body.result.content[0].text;
    assert.ok(text.includes(readFileSync("src/mcp/guide.md", "utf8").trim()));
    assert.ok(text.includes(readFileSync("src/mcp/patterns.md", "utf8").trim()));
    const schema = JSON.parse(/```json\n([\s\S]*?)\n```\s*$/.exec(text)![1]);
    assert.deepEqual(schema.networks, ["ethereum_mainnet"]);
    assert.ok(schema.fields.expression);
    assert.equal(schema.fields.check, undefined);
    assert.equal(schema.checks, undefined);
    assert.ok(text.length < 150_000);
  } finally {
    await s.close();
  }
});
