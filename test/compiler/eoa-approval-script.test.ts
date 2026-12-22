// The eoa_approval filter, run with python3 the way the engine runs a trigger condition (`python3 -c <script>`,
// match on stdin), against a loopback JSON-RPC server that answers eth_getCode. The engine reads only the last
// line: "true" drops the match, "false" lets it through to the notify trigger; a non-zero exit is a script error,
// which the engine also lets through.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { bundledEoaApprovalScript } from "../../src/compiler/index.js";

const EOA = "0xaaa0000000000000000000000000000000000001";
const CONTRACT = "0xbbb0000000000000000000000000000000000002";

/** A match whose transaction emitted these Approvals, in log order. */
function match(...approvals: [spender: string, value: string, amountName?: string][]) {
  return {
    monitor_match: {
      EVM: {
        transaction: { blockNumber: "0x10" },
        matched_on_args: {
          events: approvals.map(([spender, value, amountName = "value"]) => ({
            signature: "Approval(address,address,uint256)",
            args: [
              { name: "owner", value: "0x1111111111111111111111111111111111111111", kind: "address", indexed: true },
              { name: "spender", value: spender, kind: "address", indexed: true },
              { name: amountName, value, kind: "uint256", indexed: false },
            ],
          })),
        },
      },
    },
    args: [],
  };
}

function run(input: unknown, env: Record<string, string>): Promise<{ code: number; lastLine: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      "python3",
      ["-c", bundledEoaApprovalScript()],
      { env: { PATH: process.env.PATH ?? "", ...env } },
      (error, stdout) =>
        resolve({ code: error ? ((error.code as number) ?? 1) : 0, lastLine: stdout.trim().split("\n").pop() ?? "" }),
    );
    child.stdin!.end(JSON.stringify(input));
  });
}

describe("eoa_approval filter script", () => {
  let server: Server;
  let url: string;
  const calls: { method: string; params: unknown[] }[] = [];

  before(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: string[] };
        calls.push({ method, params });
        const result = params[0] === CONTRACT ? "0x6080604052" : "0x";
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  beforeEach(() => (calls.length = 0));

  it("lets an approval to a plain account through, reading its code at the match's block", async () => {
    const r = await run(match([EOA, "100"]), { ETH_RPC_URL: url });
    assert.deepEqual(r, { code: 0, lastLine: "false" });
    assert.deepEqual(calls, [{ method: "eth_getCode", params: [EOA, "0x10"] }]);
  });

  it("reads the amount under the name amount as well", async () => {
    assert.deepEqual(await run(match([EOA, "100", "amount"]), { ETH_RPC_URL: url }), { code: 0, lastLine: "false" });
  });

  it("drops an approval to a contract", async () => {
    assert.deepEqual(await run(match([CONTRACT, "100"]), { ETH_RPC_URL: url }), { code: 0, lastLine: "true" });
  });

  it("checks every Approval the transaction matched, not only the first", async () => {
    const both = match([CONTRACT, "100"], [EOA, "100"]);
    assert.deepEqual(await run(both, { ETH_RPC_URL: url }), { code: 0, lastLine: "false" });
    assert.deepEqual(
      calls.map((c) => c.params[0]),
      [CONTRACT, EOA],
    );
    // A reset to zero before the new allowance, as USDT requires, is skipped rather than deciding the match.
    const reset = match([EOA, "0"], [EOA, "100"]);
    assert.deepEqual(await run(reset, { ETH_RPC_URL: url }), { code: 0, lastLine: "false" });
  });

  it("drops a zero approval (a revoke) without asking the chain", async () => {
    assert.deepEqual(await run(match([EOA, "0"]), { ETH_RPC_URL: url }), { code: 0, lastLine: "true" });
    assert.deepEqual(calls, []);
  });

  it("exits non-zero when it cannot read the spender's code, so the engine lets the match through", async () => {
    assert.equal((await run(match([EOA, "100"]), {})).code, 1);
    assert.equal((await run(match([EOA, "100"]), { ETH_RPC_URL: "http://127.0.0.1:1" })).code, 1);
  });
});
