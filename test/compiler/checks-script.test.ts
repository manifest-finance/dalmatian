// The stateful checks in the notify script, run with python3 the way the engine runs the script
// (`python3 -c <script>`, payload on stdin), with the check state in a temporary directory, a local server
// standing in for the alert ingest and another for the chain's RPC.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { validateEnvelope } from "../../src/alerts/envelope.js";
import { bundledNotifyScript } from "../../src/compiler/index.js";

const TOKEN = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const FEED = "0x7d4e742018fb52e48b08be73d041c18b21de6fb5";
const ZERO = "0x" + "0".repeat(40);
const ALICE = "0x" + "a1".repeat(20);
const BOB = "0x" + "b0".repeat(20);
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ANSWER_TOPIC = "0x0559884fd3a460db3073b7fc896cc77986f16e378210ded43186175bf646fc5f";
const PREFIX = "team_acme.ethereum_mainnet.watch";
const word = (n: bigint) => BigInt.asUintN(256, n).toString(16).padStart(64, "0");
const topic = (address: string) => "0x" + address.slice(2).padStart(64, "0");

interface Item {
  event: unknown;
  log: unknown;
}

function transfer(from: string, to: string, amount: bigint, logIndex: number, token = TOKEN): Item {
  return {
    event: {
      signature: "Transfer(address,address,uint256)",
      hex_signature: TRANSFER_TOPIC,
      args: [
        { name: "from", kind: "address", indexed: true, value: from },
        { name: "to", kind: "address", indexed: true, value: to },
        { name: "value", kind: "uint256", indexed: false, value: amount.toString() },
      ],
    },
    log: {
      address: token,
      logIndex: `0x${logIndex.toString(16)}`,
      topics: [TRANSFER_TOPIC, topic(from), topic(to)],
      data: "0x" + word(amount),
    },
  };
}

function answerUpdated(current: bigint, round: bigint, logIndex: number): Item {
  return {
    event: {
      signature: "AnswerUpdated(int256,uint256,uint256)",
      hex_signature: ANSWER_TOPIC,
      args: [
        { name: "current", kind: "int256", indexed: true, value: current.toString() },
        { name: "roundId", kind: "uint256", indexed: true, value: round.toString() },
        { name: "updatedAt", kind: "uint256", indexed: false, value: "1765000000" },
      ],
    },
    log: {
      address: FEED,
      logIndex: `0x${logIndex.toString(16)}`,
      topics: [ANSWER_TOPIC, "0x" + word(current), "0x" + word(round)],
      data: "0x" + word(1765000000n),
    },
  };
}

let txCount = 0;
/** A match of one transaction carrying `items`, on a monitor with `check`. */
function match(check: unknown, items: Item[], opts: { tx?: string; block?: number; address?: string } = {}) {
  const tx = opts.tx ?? "0x" + (++txCount).toString(16).padStart(64, "0");
  return {
    monitor_match: {
      EVM: {
        network_slug: "ethereum_mainnet",
        monitor: { addresses: [{ address: opts.address ?? TOKEN }] },
        transaction: { hash: tx, blockNumber: `0x${(opts.block ?? 100).toString(16)}` },
        matched_on_args: { events: items.map((i) => i.event), functions: null },
        logs: items.map((i) => i.log),
      },
    },
    args: ["team_acme", "acme", "Watch", "HIGH", PREFIX, "", JSON.stringify(check)],
  };
}

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

interface Listener {
  url: string;
  bodies: string[];
  server: Server;
}

/** A local HTTP server recording each request body; `reply` gives the status and body. */
async function listen(reply: (body: string) => { status?: number; body?: string } = () => ({})): Promise<Listener> {
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      bodies.push(body);
      const { status = 200, body: text = "ok" } = reply(body);
      res.writeHead(status).end(text);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies, server };
}

/** A JSON-RPC server answering eth_call with `answer(to, data, block)` as 32-byte words. */
function rpc(answer: (to: string, data: string, block: number) => bigint | bigint[]): Promise<Listener> {
  return listen((body) => {
    const { params } = JSON.parse(body) as { params: [{ to: string; data: string }, string] };
    const result = "0x" + [answer(params[0].to, params[0].data, Number(params[1]))].flat().map(word).join("");
    return { body: JSON.stringify({ jsonrpc: "2.0", id: 1, result }) };
  });
}

describe("stateful checks in the notify script", () => {
  let dir: string;
  let alerts: Listener;
  let failNext = false;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "lookout-checks-"));
    failNext = false;
    alerts = await listen(() => {
      if (!failNext) return {};
      failNext = false;
      return { status: 403 }; // refused for good: a 5xx would be retried within the run
    });
  });

  afterEach(() => {
    alerts.server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function run(payload: unknown, env: Record<string, string> = {}, edit = (script: string) => script): Promise<Run> {
    return new Promise((resolve) => {
      const child = execFile(
        "python3",
        ["-c", edit(bundledNotifyScript())],
        {
          env: {
            PATH: process.env.PATH ?? "",
            LOOKOUT_ALERT_URL: `${alerts.url}/internal/alerts`,
            AWS_REGION: "us-east-2",
            AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
            AWS_SECRET_ACCESS_KEY: "secret",
            LOOKOUT_CHECK_DIR: dir,
            ...env,
          },
        },
        (error, stdout, stderr) => resolve({ code: error ? ((error.code as number) ?? 1) : 0, stdout, stderr }),
      );
      child.stdin!.end(JSON.stringify(payload));
    });
  }

  /** A check's state file: named by the hash of its key. */
  const stateFile = (key: string, suffix: string) =>
    join(dir, `${createHash("sha256").update(`${PREFIX}.${key}`).digest("hex")}.${suffix}`);

  /** The alerts posted so far, each checked against the envelope schema. */
  function posted(): Record<string, unknown>[] {
    return alerts.bodies.map((b) => {
      const envelope = JSON.parse(b) as Record<string, unknown>;
      const v = validateEnvelope(envelope);
      assert.ok(v.ok, `the router would reject this envelope: ${v.ok ? "" : v.errors.join("; ")}`);
      return envelope;
    });
  }

  async function ok(payload: unknown, env: Record<string, string> = {}): Promise<void> {
    const r = await run(payload, env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim().split("\n").at(-1), "true");
  }

  describe("frequency", () => {
    const check = { type: "frequency", window_seconds: 600, threshold: 2 };

    it("alerts once more matches than the threshold fall in the window, then waits out the cooldown", async () => {
      await ok(match(check, [transfer(ALICE, BOB, 1n, 1)]));
      await ok(match(check, [transfer(ALICE, BOB, 1n, 1)]));
      assert.equal(posted().length, 0);
      await ok(match(check, [transfer(ALICE, BOB, 1n, 7)]));
      const [alert] = posted();
      assert.equal(alert.summary, "3 matches in 10 min, more than 2");
      assert.equal(alert.log_index, 7);
      assert.deepEqual((alert.fields as unknown[]).slice(0, 2), [
        { name: "Count", value: "3 in 10 min" },
        { name: "Threshold", value: "more than 2" },
      ]);
      await ok(match(check, [transfer(ALICE, BOB, 1n, 1)]));
      assert.equal(posted().length, 1);
    });

    it("counts a match the engine runs again once", async () => {
      const again = match(check, [transfer(ALICE, BOB, 1n, 1)]);
      await ok(again);
      await ok(again);
      await ok(match(check, [transfer(ALICE, BOB, 1n, 1)]));
      assert.equal(posted().length, 0);
    });

    it("sends one alert when matches of several blocks cross the threshold at the same time", async () => {
      const one = { ...check, threshold: 1 };
      await ok(match(one, [transfer(ALICE, BOB, 1n, 1)], { block: 100 }));
      await Promise.all(
        [101, 102, 103, 104, 105, 106].map((block) => ok(match(one, [transfer(ALICE, BOB, 1n, 1)], { block }))),
      );
      assert.equal(posted().length, 1);
      rmSync(stateFile("frequency", "cooldown"));
      await ok(match(one, [transfer(ALICE, BOB, 1n, 1)], { block: 107 }));
      assert.equal(posted()[1].summary, "8 matches in 10 min, more than 1");
    });

    it("places events by their block, not by when the engine ran it", async () => {
      // 600 s is 50 blocks: run together after an outage, the first four never had 3 in one window.
      for (const block of [100, 130, 160, 190]) await ok(match(check, [transfer(ALICE, BOB, 1n, 1)], { block }));
      assert.equal(posted().length, 0);
      await ok(match(check, [transfer(ALICE, BOB, 1n, 1)], { block: 191 }));
      assert.equal(posted().length, 1);
    });

    it("counts a burst in a block that runs after newer ones", async () => {
      for (const block of [200, 400]) await ok(match(check, [transfer(ALICE, BOB, 1n, 1)], { block }));
      // Alone, more than 50 blocks from both.
      await ok(
        match(
          check,
          [1, 2, 3].map((i) => transfer(ALICE, BOB, 1n, i)),
          { block: 300 },
        ),
      );
      assert.equal(posted()[0].summary, "3 matches in 10 min, more than 2");
      rmSync(stateFile("frequency", "cooldown"));
      // Two more complete the window that ends at the newer block 400.
      await ok(
        match(
          check,
          [1, 2].map((i) => transfer(ALICE, BOB, 1n, i)),
          { block: 360 },
        ),
      );
      assert.equal(posted().length, 2);
    });

    it("keeps its window file small however many events it counts", async () => {
      const items = Array.from({ length: 300 }, (_, i) => transfer(ALICE, BOB, 1n, i));
      const busy = { ...check, window_seconds: 604800, threshold: 1_000_000 };
      for (let block = 100; block < 110; block++) await ok(match(busy, items, { block: block * 100 }));
      assert.ok(statSync(stateFile("frequency", "series")).size < 1000);
    });

    it("runs on a monitor whose name is as long as a name may be", async () => {
      for (let i = 0; i < 4; i++) {
        const m = match(check, [transfer(ALICE, BOB, 1n, 1)]);
        m.args[4] = `${"t".repeat(64)}.ethereum_mainnet.${"n".repeat(128)}`;
        await ok(m);
      }
      assert.equal(posted().length, 1);
    });

    it("exits non-zero when it runs out of time before the check finishes", async () => {
      await ok(match(check, [transfer(ALICE, BOB, 1n, 1), transfer(ALICE, BOB, 1n, 2)]));
      const hold = [
        "import fcntl, time",
        `f = open(${JSON.stringify(stateFile("frequency", "write"))}, "a")`,
        "fcntl.flock(f, fcntl.LOCK_EX)",
        'print("held", flush=True)',
        "time.sleep(30)",
      ].join("\n");
      const holder = execFile("python3", ["-c", hold], () => {});
      await new Promise((r) => holder.stdout!.once("data", r));
      try {
        const r = await run(match(check, [transfer(ALICE, BOB, 1n, 1)]), {}, (script) =>
          script.replace("_RUN_SECONDS = 13", "_RUN_SECONDS = 1"),
        );
        assert.equal(r.code, 1);
        assert.match(r.stderr, /out of time before the check finished/);
      } finally {
        holder.kill();
      }
    });

    it("starts no cooldown when the alert is not delivered, so the next match alerts", async () => {
      await ok(match(check, [transfer(ALICE, BOB, 1n, 1), transfer(ALICE, BOB, 1n, 2), transfer(ALICE, BOB, 1n, 3)]));
      assert.equal(posted().length, 1);
      rmSync(stateFile("frequency", "cooldown"));
      failNext = true;
      const failed = await run(match(check, [transfer(ALICE, BOB, 1n, 1)]));
      assert.equal(failed.code, 1);
      assert.match(failed.stderr, /alert not delivered: alert ingest answered HTTP 403/);
      await ok(match(check, [transfer(ALICE, BOB, 1n, 1)]));
      assert.equal(posted().length, 3);
    });
  });

  describe("rate_limit", () => {
    const check = { type: "rate_limit", direction: "mint", limit: "1.5", decimals: 6, window_seconds: 3600 };

    it("sums one recipient's mints over the window and alerts past the limit", async () => {
      await ok(match(check, [transfer(ZERO, ALICE, 1_000_000n, 1)]));
      await ok(match(check, [transfer(BOB, ALICE, 9_000_000n, 1)])); // a transfer, not a mint
      await ok(match(check, [transfer(ZERO, BOB, 1_000_000n, 1)])); // another recipient's window
      assert.equal(posted().length, 0);
      await ok(match(check, [transfer(ZERO, ALICE, 600_000n, 4)]));
      const [alert] = posted();
      assert.equal(alert.summary, `1.6 minted to ${ALICE} in 1 h, over the limit of 1.5`);
      assert.equal(alert.log_index, 4);
      assert.deepEqual((alert.fields as unknown[]).slice(0, 4), [
        { name: "Recipient", value: ALICE },
        { name: "This mint", value: "0.6" },
        { name: "Total in 1 h", value: "1.6" },
        { name: "Limit", value: "1.5" },
      ]);
    });

    it("keeps each token's window apart on a monitor over several tokens", async () => {
      const other = "0x" + "c0".repeat(20);
      await ok(match(check, [transfer(ZERO, ALICE, 1_000_000n, 1)]));
      await ok(match(check, [transfer(ZERO, ALICE, 1_000_000n, 1, other)], { address: other }));
      assert.equal(posted().length, 0);
    });

    it("keeps mints and burns apart when the direction is edited", async () => {
      await ok(match(check, [transfer(ZERO, ALICE, 1_400_000n, 1)]));
      await ok(match({ ...check, direction: "burn" }, [transfer(ALICE, ZERO, 200_000n, 1)]));
      assert.equal(posted().length, 0);
    });

    it("alerts on burns by their source", async () => {
      const burns = { ...check, direction: "burn" };
      await ok(match(burns, [transfer(BOB, ZERO, 2_000_000n, 2)]));
      const [alert] = posted();
      assert.equal(alert.summary, `2 burned from ${BOB} in 1 h, over the limit of 1.5`);
    });
  });

  describe("balance_below and reserve_below", () => {
    const VAULT = "0x" + "cc".repeat(20);
    const RESERVE = "0x" + "dd".repeat(20);
    const BALANCE_OF = "0x70a08231" + VAULT.slice(2).padStart(64, "0");
    const below = { type: "balance_below", holder: VAULT, decimals: 6, min: "1000" };
    const reserve = {
      type: "reserve_below",
      holder: VAULT,
      decimals: 6,
      reserve: RESERVE,
      reserve_function: "redemptionReserve()",
      reserve_selector: "0x11223344",
      reserve_decimals: 18,
      ratio: 1,
    };
    let chain: Listener;
    let balances: Record<number, bigint>;
    let required: bigint;

    beforeEach(async () => {
      balances = {};
      required = 0n;
      chain = await rpc((to, data, block) => {
        if (to === RESERVE) {
          assert.equal(data, "0x11223344");
          return required;
        }
        assert.equal(to, TOKEN);
        assert.equal(data, BALANCE_OF);
        return balances[block];
      });
    });
    afterEach(() => chain.server.close());

    const at = (block: number, balance: bigint, items: Item[], check: unknown = below, tx?: string) => {
      balances[block] = balance * 1_000_000n;
      return match(check, items, { block, tx });
    };
    const out = (amount: bigint) => transfer(VAULT, BOB, amount * 1_000_000n, 5);
    const back = (amount: bigint) => transfer(BOB, VAULT, amount * 1_000_000n, 5);
    const env = () => ({ ETH_RPC_URL: chain.url });

    it("alerts once when the balance falls below the minimum and once when it is back", async () => {
      await ok(at(100, 1000n, [out(500n)]), env()); // exactly the minimum is not below it
      assert.equal(posted().length, 0);
      await ok(at(101, 900n, [out(100n)]), env());
      await ok(at(102, 800n, [out(100n)]), env()); // still below
      assert.equal(posted().length, 1);
      await ok(at(103, 1200n, [back(400n)]), env());
      await ok(at(104, 1100n, [out(100n)]), env()); // still above
      const [fell, recovered, ...rest] = posted();
      assert.equal(rest.length, 0);
      assert.equal(fell.summary, "balance 900 is below the minimum of 1,000");
      assert.equal(fell.resolved, undefined);
      assert.equal(fell.log_index, 5);
      assert.deepEqual((fell.fields as unknown[]).slice(0, 5), [
        { name: "Holder", value: VAULT },
        { name: "Balance", value: "900" },
        { name: "Moved in this transaction", value: "-100" },
        { name: "Minimum", value: "1,000" },
        { name: "Short by", value: "100" },
      ]);
      assert.equal(recovered.summary, "balance 1,200 is back at or above the minimum of 1,000");
      assert.equal(recovered.resolved, true);
    });

    it("compares the balance with a share of what another contract returns, in that contract's decimals", async () => {
      required = 5000n * 10n ** 18n;
      const fifth = { ...reserve, ratio: 0.2 };
      await ok(at(100, 1000n, [out(1n)], fifth), env());
      assert.equal(posted().length, 0);
      required = 5001n * 10n ** 18n;
      await ok(at(101, 1000n, [out(1n)], fifth), env());
      const [alert] = posted();
      assert.equal(
        alert.summary,
        `balance 1,000 is below the 1,000.2 required (20% of redemptionReserve() on ${RESERVE})`,
      );
      assert.deepEqual((alert.fields as unknown[]).slice(3, 6), [
        { name: "Required", value: "1,000.2" },
        { name: "Reserve", value: `5,001 from redemptionReserve() on ${RESERVE}` },
        { name: "Short by", value: "0.2" },
      ]);
    });

    it("reads nothing for transfers that do not move the holder's balance", async () => {
      await ok(match(below, [transfer(ALICE, BOB, 1n, 1), transfer(VAULT, VAULT, 1n, 2)]), env());
      assert.equal(chain.bodies.length, 0);
    });

    it("reads a block once, and skips a block older than the last one read", async () => {
      await ok(at(101, 2000n, [out(1n)]), env());
      await ok(at(101, 2000n, [out(1n)]), env());
      await ok(at(100, 1n, [out(1n)]), env());
      assert.equal(chain.bodies.length, 1);
      assert.equal(posted().length, 0);
    });

    it("sends one alert when two matches in a block run at the same time", async () => {
      const both = [at(100, 1n, [out(1n)]), at(100, 1n, [out(2n)])];
      await Promise.all(both.map((m) => ok(m, env())));
      assert.equal(posted().length, 1);
    });

    it("tries again on the next transfer when the alert was not delivered", async () => {
      failNext = true;
      assert.equal((await run(at(100, 1n, [out(1n)]), env())).code, 1);
      await ok(at(101, 1n, [out(1n)]), env());
      await ok(at(102, 1n, [out(1n)]), env());
      assert.equal(posted().length, 2);
    });

    it("reads again when the node is busy or behind, and not when the contract reverts", async () => {
      const replies = [
        { status: 429 },
        { body: JSON.stringify({ error: { code: -32000, message: "header not found" } }) },
        { body: JSON.stringify({ result: "0x" + word(1n) }) },
      ];
      const busy = await listen(() => replies.shift()!);
      const reverts = await listen(() => ({
        body: JSON.stringify({ error: { code: 3, message: "execution reverted" } }),
      }));
      try {
        await ok(at(100, 1n, [out(1n)]), { ETH_RPC_URL: busy.url });
        assert.equal(busy.bodies.length, 3);
        assert.equal(posted().length, 1);
        const r = await run(at(101, 1n, [out(1n)]), { ETH_RPC_URL: reverts.url });
        assert.equal(r.code, 1);
        assert.match(r.stderr, /the call reverted/);
        assert.equal(reverts.bodies.length, 1);
      } finally {
        busy.server.close();
        reverts.server.close();
      }
    });

    it("alerts on a second fall when the refill happened while the monitor was paused", async () => {
      await ok(at(100, 900n, [out(1n)]), env());
      balances[199] = 5_000_000_000n;
      await ok(at(200, 800n, [out(1n)]), env());
      assert.equal(posted().length, 2);
      balances[299] = 800_000_000n;
      await ok(at(300, 700n, [out(1n)]), env());
      assert.equal(posted().length, 2);
    });

    it("compares afresh after the minimum is edited", async () => {
      await ok(at(100, 900n, [out(1n)]), env());
      await ok(at(101, 900n, [out(1n)]), env());
      assert.equal(posted().length, 1);
      await ok(at(102, 900n, [out(1n)], { ...below, min: "2000" }), env());
      assert.equal(posted().length, 2);
    });

    it("sends nothing and records nothing when a read fails", async () => {
      const broken = await listen(() => ({ status: 403 }));
      try {
        const r = await run(at(100, 1n, [out(1n)], reserve), { ETH_RPC_URL: broken.url });
        assert.equal(r.code, 1);
        assert.match(r.stderr, /check not run: eth_call failed/);
      } finally {
        broken.server.close();
      }
      required = 10n ** 24n;
      await ok(at(100, 1n, [out(1n)], reserve), env());
      assert.equal(posted().length, 1);
    });
  });

  describe("supply_change", () => {
    const check = { type: "supply_change", percent: 0.05, window_seconds: 3600, decimals: 6 };

    it("reads the supply on a mint, against the supply before it for the first sample", async () => {
      const chain = await rpc((to, data, block) => {
        assert.equal(to, TOKEN);
        assert.equal(data, "0x18160ddd");
        return block < 100 ? 1_000_000_000n : 1_100_000_000n;
      });
      try {
        await ok(match(check, [transfer(ZERO, ALICE, 100_000_000n, 3)]), { ETH_RPC_URL: chain.url });
        const [alert] = posted();
        assert.equal(alert.summary, "total supply moved +10% in 1 h: 1,000 to 1,100");
        assert.deepEqual((alert.fields as unknown[])[3], { name: "Threshold", value: "more than 5%" });
        assert.equal(chain.bodies.length, 2);
      } finally {
        chain.server.close();
      }
    });

    it("reads nothing for a transfer between holders", async () => {
      const chain = await rpc(() => 1n);
      try {
        await ok(match(check, [transfer(ALICE, BOB, 100_000_000n, 3)]), { ETH_RPC_URL: chain.url });
        assert.equal(chain.bodies.length, 0);
        assert.equal(posted().length, 0);
      } finally {
        chain.server.close();
      }
    });

    it("sends nothing and exits non-zero when the read fails, without naming the RPC URL", async () => {
      const chain = await listen(() => ({ status: 500 }));
      try {
        const r = await run(match(check, [transfer(ZERO, ALICE, 1n, 3)]), {
          ETH_RPC_URL: `${chain.url}/v2/secret-key`,
        });
        assert.equal(r.code, 1);
        assert.match(r.stderr, /check not run: eth_call failed \(HTTP 500\)/);
        assert.doesNotMatch(r.stderr, /secret-key/);
        assert.equal(posted().length, 0);
      } finally {
        chain.server.close();
      }
    });
  });

  describe("oracle_change", () => {
    const check = { type: "oracle_change", percent: 0.05, window_seconds: 86400, decimals: 8 };

    it("measures each answer against the one in force when the window opened, reading only the first baseline", async () => {
      const chain = await rpc((to, data) => {
        assert.equal(to, FEED);
        assert.equal(data, "0x50d25bcd");
        return 100_00000000n;
      });
      try {
        const env = { ETH_RPC_URL: chain.url };
        await ok(match(check, [answerUpdated(103_00000000n, 1n, 0)], { address: FEED }), env);
        assert.equal(posted().length, 0);
        await ok(match(check, [answerUpdated(106_00000000n, 2n, 0)], { address: FEED }), env);
        const [alert] = posted();
        assert.equal(alert.summary, "answer moved +6% in 1 d: 100 to 106");
        assert.equal(chain.bodies.length, 1);
      } finally {
        chain.server.close();
      }
    });

    it("measures against the value before the window once there is one, also in a block that runs late", async () => {
      const chain = await rpc(() => 100_00000000n);
      const env = { ETH_RPC_URL: chain.url };
      const hour = { ...check, window_seconds: 3600 };
      const answer = (value: bigint, block: number) =>
        ok(match(hour, [answerUpdated(value * 100000000n, 1n, 0)], { address: FEED, block }), env);
      try {
        await answer(101n, 1000);
        await answer(104n, 1400); // +2.97% on block 1000's
        await answer(104n, 2400);
        assert.equal(posted().length, 0);
        await answer(90n, 1900); // late: against block 1400's 104
        assert.equal(posted()[0].summary, "answer moved -13.4615% in 1 h: 104 to 90");
        assert.equal(chain.bodies.length, 1);
      } finally {
        chain.server.close();
      }
    });

    it("measures a fall as well", async () => {
      const chain = await rpc(() => 100_00000000n);
      try {
        await ok(match(check, [answerUpdated(90_00000000n, 1n, 0)], { address: FEED }), { ETH_RPC_URL: chain.url });
        assert.equal(posted()[0].summary, "answer moved -10% in 1 d: 100 to 90");
      } finally {
        chain.server.close();
      }
    });
  });

  describe("depeg", () => {
    const POOL = "0x3416cf6c708da44db2624d63ea0aaef7113527c6";
    const FEED0 = "0x8fffffd4afb6115b954bd326cbe7b4ba576818f6";
    const FEED1 = "0x3e7d1eab13ad0104d2750b8863b489d65364e32d";
    const check = {
      type: "depeg",
      pool: POOL,
      token0_decimals: 6,
      token1_decimals: 6,
      warn_band: [0.995, 1.005],
      critical_band: [0.98, 1.02],
      feeds: [FEED0, FEED1],
    };
    const now = () => BigInt(Math.floor(Date.now() / 1000));

    /** A chain where the pool trades at `pool` (slot0 and TWAP) and the feeds' ratio is `oracle`. */
    function chain(pool: number, oracle: number, feedAge = 60n, twap = pool): Promise<Listener> {
      const tick = BigInt(Math.round(Math.log(twap) / Math.log(1.0001)));
      return rpc((to, data) => {
        if (to === POOL && data === "0x3850c7bd") return BigInt(Math.round(Math.sqrt(pool) * 2 ** 96));
        if (to === POOL && data.startsWith("0x883bdbfd")) return [0x40n, 0xa0n, 2n, 0n, tick * 1800n, 2n, 0n, 0n];
        if (data === "0x313ce567") return 8n;
        const answer = BigInt(Math.round((to === FEED0 ? oracle : 1) * 1e8));
        if (data === "0xfeaf968c") return [1n, answer, now() - feedAge, now() - feedAge, 1n];
        throw new Error(`unexpected call ${to} ${data}`);
      });
    }

    async function depeg(pool: number, oracle: number, feedAge?: bigint, twap?: number): Promise<Listener> {
      const c = await chain(pool, oracle, feedAge, twap);
      try {
        // Each run reads afresh: the once-a-minute read limit is tested on its own below.
        rmSync(stateFile("depeg.read", "cooldown"), { force: true });
        await ok(match(check, [transfer(ALICE, BOB, 1n, 1)]), { ETH_RPC_URL: c.url });
        return c;
      } finally {
        c.server.close();
      }
    }

    it("alerts CRITICAL when the pool and the oracle are both outside the critical band", async () => {
      await depeg(0.97, 0.97);
      const [alert] = posted();
      assert.equal(alert.severity, "CRITICAL");
      assert.match(
        alert.summary as string,
        /^depeg: the pool price 0\.970000 \(30-min TWAP 0\.9\d{5}\) is outside the critical band \[0\.98, 1\.02\]; the oracle agrees at 0\.970000$/,
      );
      assert.deepEqual(
        (alert.fields as { name: string }[]).slice(0, 4).map((f) => f.name),
        ["Pool price", "30-min TWAP", "Oracle", "Bands"],
      );
    });

    it("keeps the monitor's severity outside only the warn band, and escalates inside the cooldown", async () => {
      await depeg(0.99, 0.99);
      await depeg(0.97, 0.97);
      await depeg(0.97, 0.97); // the same level waits out the cooldown
      assert.deepEqual(
        posted().map((a) => a.severity),
        ["HIGH", "CRITICAL"],
      );
      assert.match(posted()[0].summary as string, /outside the warn band \[0\.995, 1\.005\]/);
    });

    it("reports a signal only one side confirms as INFO", async () => {
      await depeg(0.97, 1);
      await depeg(1, 0.97);
      const [dislocation, oracle] = posted();
      assert.equal(dislocation.severity, "INFO");
      assert.match(dislocation.summary as string, /^pool dislocation: .* but the oracle holds the peg at 1\.000000$/);
      assert.equal(oracle.severity, "INFO");
      assert.match(oracle.summary as string, /^oracle depeg: the oracle price 0\.970000 is outside the critical band/);
    });

    it("alerts from the pool alone when a feed is stale", async () => {
      await depeg(0.97, 0.97, 49n * 3600n);
      const [alert] = posted();
      assert.equal(alert.severity, "CRITICAL");
      assert.match(alert.summary as string, /the oracle is unavailable, so this is the pool alone$/);
    });

    it("stays quiet inside both bands, and when only the settled price is out while the TWAP is in", async () => {
      await depeg(1.001, 1);
      await depeg(0.97, 1, undefined, 1);
      assert.equal(posted().length, 0);
    });

    it("does not page on the pool alone when the node fails to answer for the feeds", async () => {
      const c = await listen((body) => {
        const { to, data } = (JSON.parse(body) as { params: [{ to: string; data: string }] }).params[0];
        if (to !== POOL) return { status: 503 };
        const words =
          data === "0x3850c7bd"
            ? [BigInt(Math.round(Math.sqrt(0.9) * 2 ** 96))]
            : [64n, 160n, 2n, 0n, -1896300n, 2n, 0n, 0n];
        return { body: JSON.stringify({ result: "0x" + words.map(word).join("") }) };
      });
      try {
        const r = await run(match(check, [transfer(ALICE, BOB, 1n, 1)]), { ETH_RPC_URL: c.url });
        assert.equal(r.code, 1);
        assert.match(r.stderr, /HTTP 503/);
        assert.equal(posted().length, 0);
      } finally {
        c.server.close();
      }
    });

    it("alerts from the pool alone when a feed's contract fails", async () => {
      const tick = BigInt(Math.round(Math.log(0.97) / Math.log(1.0001)));
      const broken = await listen((body) => {
        const { to, data } = (JSON.parse(body) as { params: [{ to: string; data: string }] }).params[0];
        if (to !== POOL)
          return { body: JSON.stringify({ error: { code: -32000, message: "invalid opcode: INVALID" } }) };
        const slot0 = [BigInt(Math.round(Math.sqrt(0.97) * 2 ** 96))];
        const words = data === "0x3850c7bd" ? slot0 : [64n, 160n, 2n, 0n, tick * 1800n, 2n, 0n, 0n];
        return { body: JSON.stringify({ result: "0x" + words.map(word).join("") }) };
      });
      try {
        await ok(match(check, [transfer(ALICE, BOB, 1n, 1)]), { ETH_RPC_URL: broken.url });
        assert.match(String(posted()[0].summary), /the oracle is unavailable/);
      } finally {
        broken.server.close();
      }
    });

    it("reads at most once a minute", async () => {
      const c = await chain(0.97, 0.97);
      try {
        await ok(match(check, [transfer(ALICE, BOB, 1n, 1)]), { ETH_RPC_URL: c.url });
        const reads = c.bodies.length;
        assert.equal(reads, 6);
        await ok(match(check, [transfer(ALICE, BOB, 1n, 1)]), { ETH_RPC_URL: c.url });
        assert.equal(c.bodies.length, reads);
      } finally {
        c.server.close();
      }
    });
  });

  it("sends nothing and exits non-zero on a check it cannot run", async () => {
    for (const check of [
      { type: "frequency", window_seconds: "soon", threshold: 1 },
      { type: "depeg" },
      { type: "nope" },
    ]) {
      const r = await run(match(check, [transfer(ALICE, BOB, 1n, 1)]));
      assert.equal(r.code, 1);
      assert.match(r.stderr, /check not run: /);
    }
    assert.equal(posted().length, 0);
  });

  it("leaves a monitor without a check alone: one alert per event", async () => {
    const plain = match(null, [transfer(ALICE, BOB, 1n, 1), transfer(ALICE, BOB, 2n, 2)]);
    plain.args = plain.args.slice(0, 5);
    await ok(plain);
    assert.equal(posted().length, 2);
  });
});

describe("the check state", () => {
  /** Runs `code` after the script's definitions, with `dir` bound to a fresh directory; returns its JSON stdout. */
  function evaluate<T>(code: string): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), "lookout-store-"));
    const program = `${bundledNotifyScript().replace(/\nif __name__ == "__main__":\n {4}main\(\)\n$/, "\n")}
import json
dir = ${JSON.stringify(dir)}
${code}
`;
    return new Promise<T>((resolve, reject) => {
      execFile("python3", ["-c", program], { env: { PATH: process.env.PATH ?? "" } }, (error, stdout, stderr) => {
        rmSync(dir, { recursive: true, force: true });
        if (error) reject(new Error(stderr));
        else resolve(JSON.parse(stdout) as T);
      });
    });
  }

  it("measures a 7-day window to within one six-hundredth of it, in a bounded number of buckets", async () => {
    const [count, buckets] = await evaluate<number[]>(`
s = WindowStore(dir)
for block in range(100, 100 + 50400 + 5000, 100):
    count = s.most("k", 604800, block * 12, block, [(str(block), 1)])
print(json.dumps([count, len(s._load("k", "series"))]))
`);
    assert.ok(count >= 505 && count <= 506, String(count));
    assert.ok(buckets <= 622, String(buckets));
  });

  it("counts an event twice, and never loses it, when a run is killed while recording it", async () => {
    const out = await evaluate<number[]>(`
s = WindowStore(dir)
saved = s._save
def killed(*args):
    saved(*args)
    raise KeyboardInterrupt
s._save = killed
try:
    s.most("k", 600, 1200, 100, [("a", 5)])
except KeyboardInterrupt:
    pass
s._save = saved
print(json.dumps([s.most("k", 600, 1200, 100, [("a", 5)]), s.most("k", 600, 1200, 100, [("a", 5)])]))
`);
    assert.deepEqual(out, [10, 10]);
  });

  it("refuses a state-key prefix that could leave the state directory", async () => {
    const out = await evaluate<string[]>(`
errors = []
for prefix in ["../x", ".hidden", "a/b", ""]:
    try:
        run_check({"type": "frequency", "window_seconds": 1, "threshold": 1}, {}, prefix, WindowStore(dir), 0)
    except CheckError as e:
        errors.append(str(e))
print(json.dumps(errors))
`);
    assert.equal(out.length, 4);
  });
});
