import { checkShapeError } from "../../src/compiler/compile.js";
import assert from "node:assert/strict";

import {
  bundledEoaApprovalScript,
  compile,
  EOA_APPROVAL_SCRIPT_FILE,
  liveFunctions,
  nextVersion,
  type CompileError,
  type CompileResult,
} from "../../src/compiler/index.js";
import { monitor, spikeTeam, team } from "./helpers.js";

function errorsOf(result: CompileResult): CompileError[] {
  assert.ok(result.errors.length > 0, "expected compile errors");
  return result.errors;
}

function snapshotOf(result: CompileResult) {
  assert.deepEqual(result.errors, [], "expected no compile errors");
  return result.snapshot;
}

const MAINNET = "ethereum_mainnet";
const APPROVAL = "event Approval(address indexed owner, address indexed spender, uint256 value)";

describe("compile", () => {
  describe("output", () => {
    it("prefixes monitor names with the team slug and lowercases addresses", () => {
      const s = snapshotOf(compile([team("acme", [monitor()])], MAINNET));
      const m = JSON.parse(s.files["monitors/acme_bridge_paused.json"]);
      assert.equal(m.name, "acme: Bridge paused");
      assert.equal(m.addresses[0].address, "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd");
      assert.deepEqual(m.triggers, ["acme_bridge_paused_notify"]);
      assert.deepEqual(m.match_conditions.events, [{ signature: "Paused(address)", expression: null }]);
    });

    it("passes severity through as a label in the trigger arguments, with no tier mapping", () => {
      for (const severity of ["INFO", "HIGH", "CRITICAL"] as const) {
        const s = snapshotOf(compile([team("acme", [monitor({ severity })], "team_1")], MAINNET));
        const t = JSON.parse(s.files["triggers/acme_bridge_paused_notify.json"]).acme_bridge_paused_notify;
        assert.deepEqual(t.config.arguments, [
          "team_1",
          "acme",
          "Bridge paused",
          severity,
          "team_1.ethereum_mainnet.bridge_paused",
        ]);
      }
    });

    it("passes the monitor's reason as a sixth trigger argument, only when it has one", () => {
      const s = snapshotOf(
        compile([team("acme", [monitor({ reason: "Stops every bridge transfer" })], "team_1")], MAINNET),
      );
      const t = JSON.parse(s.files["triggers/acme_bridge_paused_notify.json"]).acme_bridge_paused_notify;
      assert.deepEqual(t.config.arguments.slice(4), [
        "team_1.ethereum_mainnet.bridge_paused",
        "Stops every bridge transfer",
      ]);
      // A caller that skipped the contract (the CLI) cannot put a non-string into the engine's trigger arguments.
      const bad = compile(
        [team("acme", [{ ...monitor(), reason: 42 } as unknown as ReturnType<typeof monitor>])],
        MAINNET,
      );
      assert.deepEqual(
        errorsOf(bad).map((e) => e.code),
        ["invalid_monitor"],
      );
    });

    it("attaches our notify script and never a tenant's", () => {
      const s = snapshotOf(compile([team("acme", [monitor()])], MAINNET, { previousVersion: "v6" }));
      const t = JSON.parse(s.files["triggers/acme_bridge_paused_notify.json"]).acme_bridge_paused_notify;
      assert.equal(t.trigger_type, "script");
      assert.equal(t.config.language, "Python");
      assert.equal(t.config.script_path, "./rules/v7/triggers/scripts/lookout_notify.py");
      assert.match(s.files["triggers/scripts/lookout_notify.py"], /^#!\/usr\/bin\/env python3/);
    });

    it("writes script paths under the configured reload directory", () => {
      const s = snapshotOf(compile([team("acme", [monitor()])], MAINNET, { scriptRoot: "/srv/lookout/rules/" }));
      const t = JSON.parse(s.files["triggers/acme_bridge_paused_notify.json"]).acme_bridge_paused_notify;
      assert.equal(t.config.script_path, "/srv/lookout/rules/v1/triggers/scripts/lookout_notify.py");
    });

    it("gives each event of a multi-event monitor its own spec entry and the shared expression", () => {
      const m = monitor({
        events: [
          "event Transfer(address indexed from, address indexed to, uint256 value)",
          "event Approval(address indexed owner, address indexed spender, uint256 value)",
        ],
        expression: "value > 10",
      });
      const s = snapshotOf(compile([team("acme", [m])], MAINNET));
      const out = JSON.parse(s.files["monitors/acme_bridge_paused.json"]);
      assert.deepEqual(
        out.addresses[0].contract_spec.map((e: { name: string }) => e.name),
        ["Transfer", "Approval"],
      );
      assert.deepEqual(out.match_conditions.events, [
        { signature: "Transfer(address,address,uint256)", expression: "value > 10" },
        { signature: "Approval(address,address,uint256)", expression: "value > 10" },
      ]);
    });

    it("compiles several teams into one snapshot without cross-team collisions", () => {
      const s = snapshotOf(
        compile(
          [
            team("acme", [monitor({ name: "x y" })]),
            team("acme-x", [monitor({ name: "y" })]),
            team("globex", [monitor({ name: "Bridge paused" })]),
          ],
          MAINNET,
        ),
      );
      assert.deepEqual(Object.keys(s.files), [
        "monitors/acme-x_y.json",
        "monitors/acme_x_y.json",
        "monitors/globex_bridge_paused.json",
        "triggers/acme-x_y_notify.json",
        "triggers/acme_x_y_notify.json",
        "triggers/globex_bridge_paused_notify.json",
        "triggers/scripts/lookout_notify.py",
      ]);
    });

    it("validates disabled monitors but leaves them out of the snapshot", () => {
      const s = snapshotOf(compile([team("acme", [monitor(), monitor({ name: "Off", enabled: false })])], MAINNET));
      assert.ok(!("monitors/acme_off.json" in s.files));
      const bad = errorsOf(
        compile([team("acme", [monitor({ name: "Off", enabled: false, events: ["event Bad(foo x)"] })])], MAINNET),
      );
      assert.equal(bad[0].code, "invalid_event");
    });

    it("leaves monitors on another configured chain for that chain's snapshot", () => {
      const s = snapshotOf(
        compile([team("acme", [monitor(), monitor({ name: "Avax", network: "avalanche_c_chain" })])], MAINNET, {
          configuredChains: [MAINNET, "avalanche_c_chain"],
        }),
      );
      assert.ok(!("monitors/acme_avax.json" in s.files));
      assert.equal(s.chain, MAINNET);
    });

    it("emits a snapshot with only the script when no monitor is enabled", () => {
      const s = snapshotOf(compile([team("acme", [])], MAINNET));
      assert.deepEqual(Object.keys(s.files), ["triggers/scripts/lookout_notify.py"]);
    });
  });

  describe("functions, transactions and several addresses", () => {
    const SWEEP = "function sweep(address token, address to, uint256 amount)";
    const compiled = (m: ReturnType<typeof monitor>) =>
      JSON.parse(snapshotOf(compile([team("acme", [m])], MAINNET)).files["monitors/acme_bridge_paused.json"]);

    it("compiles a function to a spec entry and the signature the engine derives from it", () => {
      const out = compiled(monitor({ events: undefined, functions: [SWEEP], expression: "amount > 10" }));
      assert.deepEqual(out.addresses[0].contract_spec, [
        {
          inputs: [
            { internalType: "address", name: "token", type: "address" },
            { internalType: "address", name: "to", type: "address" },
            { internalType: "uint256", name: "amount", type: "uint256" },
          ],
          name: "sweep",
          outputs: [],
          stateMutability: "nonpayable",
          type: "function",
        },
      ]);
      assert.deepEqual(out.match_conditions, {
        events: [],
        functions: [{ signature: "sweep(address,address,uint256)", expression: "amount > 10" }],
        transactions: [{ status: "Any", expression: null }],
      });
    });

    it("compiles every accepted monitor with transaction status Any, so the engine fetches no receipts for it", () => {
      // With any other status the engine (upstream 1.7.0 and later) fetches a receipt for every transaction
      // without logs in every block, per monitor. An event match is only possible in a transaction with logs,
      // which did not revert, so Any matches exactly what Success did for an event-only monitor.
      const event = "event Swept(address token, address to, uint256 amount)";
      const status = (m: ReturnType<typeof monitor>) => compiled(m).match_conditions.transactions[0].status;
      assert.equal(status(monitor()), "Any");
      assert.equal(status(monitor({ transaction: { status: "any", expression: null } })), "Any");
      assert.equal(status(monitor({ transaction: { status: "success", expression: null } })), "Any");
      assert.equal(status(monitor({ transaction: { status: "success", expression: "value > 0" } })), "Any");
      assert.equal(status(monitor({ events: [event], functions: [SWEEP] })), "Any");
      assert.equal(status(monitor({ events: undefined, transaction: { status: "any", expression: null } })), "Any");
    });

    it("passes a transaction expression through and compiles a transaction-only monitor", () => {
      const out = compiled(monitor({ events: undefined, transaction: { status: "any", expression: "value > 0" } }));
      assert.deepEqual(out.addresses[0].contract_spec, []);
      assert.deepEqual(out.match_conditions, {
        events: [],
        functions: [],
        transactions: [{ status: "Any", expression: "value > 0" }],
      });
    });

    it("repeats the spec for every address, lowercased and sorted", () => {
      const out = compiled(
        monitor({
          address: undefined,
          addresses: ["0x00000000000000000000000000000000000000Bb", "0x00000000000000000000000000000000000000aA"],
        }),
      );
      assert.deepEqual(
        out.addresses.map((a: { address: string }) => a.address),
        ["0x00000000000000000000000000000000000000aa", "0x00000000000000000000000000000000000000bb"],
      );
      assert.deepEqual(out.addresses[0].contract_spec, out.addresses[1].contract_spec);
    });

    it("gives every monitor on an address the function entries of all of them, since the engine reads the first spec it finds there", () => {
      const pause = "function pause(bool on)";
      const result = compile(
        [
          team("acme", [
            monitor({ name: "Events" }),
            monitor({ name: "Sweeps", events: undefined, functions: [SWEEP] }),
            monitor({ name: "Elsewhere", address: "0x00000000000000000000000000000000000000aa" }),
          ]),
          team("globex", [monitor({ name: "Pauses", events: undefined, functions: [pause] })]),
        ],
        MAINNET,
      );
      const names = (file: string) =>
        JSON.parse(snapshotOf(result).files[file]).addresses[0].contract_spec.map((e: { name: string }) => e.name);
      assert.deepEqual(names("monitors/acme_events.json"), ["Paused", "pause", "sweep"]);
      assert.deepEqual(names("monitors/acme_sweeps.json"), ["pause", "sweep"]);
      assert.deepEqual(names("monitors/globex_pauses.json"), ["pause", "sweep"]);
      assert.deepEqual(names("monitors/acme_elsewhere.json"), ["Paused"]);
    });

    it("leaves out monitors that name one function's parameters differently on one address", () => {
      const other = "function sweep(address asset, address recipient, uint256 amount)";
      const result = compile(
        [
          team("acme", [
            monitor({ name: "A", events: undefined, functions: [SWEEP] }),
            monitor({ name: "B", events: undefined, functions: [SWEEP] }),
            monitor({ name: "Kept" }),
          ]),
          team("globex", [monitor({ name: "C", events: undefined, functions: [other] })]),
        ],
        MAINNET,
      );
      assert.deepEqual(
        result.errors.map((e) => [e.team, e.monitor, e.code]),
        [
          ["acme", "A", "invalid_function"],
          ["acme", "B", "invalid_function"],
          ["globex", "C", "invalid_function"],
        ],
      );
      assert.doesNotMatch(JSON.stringify(result.errors), /globex.*acme|"C".*"A"/);
      assert.deepEqual(
        Object.keys(result.snapshot.files).filter((f) => f.startsWith("monitors/")),
        ["monitors/acme_kept.json"],
      );
      assert.deepEqual(
        JSON.parse(result.snapshot.files["monitors/acme_kept.json"]).addresses[0].contract_spec.length,
        1,
      );
    });

    it("bounds the functions declared on one address across its monitors", () => {
      const fns = (from: number, n: number) => Array.from({ length: n }, (_, i) => `function f${from + i}(uint256 a)`);
      const two = (n: number) =>
        compile(
          [
            team("acme", [
              monitor({ name: "A", events: undefined, functions: fns(0, 32) }),
              monitor({ name: "B", events: undefined, functions: fns(32, n) }),
              monitor({ name: "Events" }),
            ]),
          ],
          MAINNET,
        );
      assert.deepEqual(two(32).errors, []);
      assert.deepEqual(
        two(33).errors.map((e) => [e.monitor, e.code]),
        [
          ["A", "invalid_function"],
          ["B", "invalid_function"],
        ],
      );
      assert.deepEqual(
        JSON.parse(two(33).snapshot.files["monitors/acme_events.json"]).addresses[0].contract_spec.length,
        1,
      );
    });

    it("keeps the live declaration on a cross-team conflict and leaves out only the newcomer", () => {
      const renamed = "function sweep(address asset, address recipient, uint256 amount)";
      const acme = team("acme", [
        monitor({ name: "A", events: undefined, functions: [SWEEP] }),
        monitor({ name: "Kept" }),
      ]);
      const live = liveFunctions(compile([acme], MAINNET).snapshot.files);
      const result = compile(
        [acme, team("globex", [monitor({ name: "C", events: undefined, functions: [renamed] })])],
        MAINNET,
        {
          liveFunctions: live,
        },
      );
      assert.deepEqual(
        result.errors.map((e) => [e.team, e.monitor, e.code]),
        [["globex", "C", "invalid_function"]],
      );
      assert.match(result.errors[0].reason, /already live with different parameter names/);
      assert.doesNotMatch(result.errors[0].reason, /acme|asset|token/);
      assert.deepEqual(
        Object.keys(result.snapshot.files).filter((f) => f.startsWith("monitors/")),
        ["monitors/acme_a.json", "monitors/acme_kept.json"],
      );
      // The order the teams arrive in does not matter.
      assert.deepEqual(
        compile([team("globex", [monitor({ name: "C", events: undefined, functions: [renamed] })]), acme], MAINNET, {
          liveFunctions: live,
        }).errors.map((e) => e.team),
        ["globex"],
      );
    });

    it("leaves out every member of a conflict that has no live declaration to defer to", () => {
      const renamed = "function sweep(address asset, address recipient, uint256 amount)";
      const live = liveFunctions(
        compile(
          [team("initech", [monitor({ name: "Other", events: undefined, functions: ["function pause()"] })])],
          MAINNET,
        ).snapshot.files,
      );
      const result = compile(
        [
          team("acme", [monitor({ name: "A", events: undefined, functions: [SWEEP] })]),
          team("globex", [monitor({ name: "C", events: undefined, functions: [renamed] })]),
        ],
        MAINNET,
        { liveFunctions: live },
      );
      assert.deepEqual(
        result.errors.map((e) => e.monitor),
        ["A", "C"],
      );
    });

    it("keeps the live functions of an address over the budget and leaves out the monitors that add new ones", () => {
      const fns = (from: number, n: number) => Array.from({ length: n }, (_, i) => `function f${from + i}(uint256 a)`);
      const acme = team("acme", [
        monitor({ name: "A", events: undefined, functions: fns(0, 60) }),
        monitor({ name: "Events" }),
      ]);
      const live = liveFunctions(compile([acme], MAINNET).snapshot.files);
      const globex = team("globex", [
        monitor({ name: "Shared", events: undefined, functions: fns(0, 2) }),
        monitor({ name: "New", events: undefined, functions: fns(60, 5) }),
      ]);
      const result = compile([acme, globex], MAINNET, { liveFunctions: live });
      assert.deepEqual(
        result.errors.map((e) => [e.team, e.monitor]),
        [["globex", "New"]],
      );
      assert.match(result.errors[0].reason, /adds functions that are not live there yet/);
      const spec = JSON.parse(result.snapshot.files["monitors/acme_events.json"]).addresses[0].contract_spec;
      assert.equal(spec.length, 61);
    });

    it("refuses a status that would need a receipt for every log-less transaction", () => {
      const codes = (m: ReturnType<typeof monitor>) =>
        errorsOf(compile([team("acme", [m])], MAINNET)).map((e) => e.code);
      const failure = { status: "failure", expression: null } as const;
      const success = { status: "success", expression: null } as const;
      assert.deepEqual(codes(monitor({ events: undefined, functions: [SWEEP], transaction: failure })), [
        "unsupported_transaction",
      ]);
      assert.deepEqual(codes(monitor({ events: undefined, functions: [SWEEP], transaction: success })), [
        "unsupported_transaction",
      ]);
      assert.deepEqual(codes(monitor({ events: undefined, transaction: success })), ["unsupported_transaction"]);
      assert.deepEqual(codes(monitor({ transaction: failure })), ["unsupported_transaction"]);
      // The verdict follows what the monitor declares: a declaration that does not parse adds no status error, and hides none.
      assert.deepEqual(codes(monitor({ events: ["event Broken(notatype x)"], transaction: success })), [
        "invalid_event",
      ]);
      assert.deepEqual(codes(monitor({ functions: ["function broken(notatype x)"], transaction: success })), [
        "invalid_function",
        "unsupported_transaction",
      ]);
    });

    it("refuses a transaction expression over unknown fields, gas_used, or bad grammar", () => {
      const reason = (expression: string) =>
        errorsOf(
          compile(
            [team("acme", [monitor({ events: undefined, transaction: { status: "any", expression } })])],
            MAINNET,
          ),
        ).map((e) => [e.code, e.reason]);
      assert.match(String(reason("amount > 1")), /invalid_transaction.*refers to "amount"/);
      assert.match(String(reason("gas_used > 1")), /invalid_transaction.*gas_used/);
      assert.match(String(reason("value >")), /invalid_transaction.*does not parse/);
      assert.match(String(reason(" ")), /invalid_transaction,transaction\.expression must not be empty/);
    });

    it("checks the expression against every event and every function", () => {
      const event = "event Swept(address token, uint256 amount)";
      const both = (expression: string) =>
        compile([team("acme", [monitor({ events: [event], functions: [SWEEP], expression })])], MAINNET);
      assert.deepEqual(both("amount > 1").errors, []);
      assert.match(
        errorsOf(both("to == 0x0000000000000000000000000000000000000001"))[0].reason,
        /event Swept\(address,uint256\) does not declare/,
      );
      const fnOnly = compile(
        [team("acme", [monitor({ events: undefined, functions: [SWEEP], expression: "value > 1" })])],
        MAINNET,
      );
      assert.match(errorsOf(fnOnly)[0].reason, /function sweep\(address,address,uint256\) does not declare/);
    });

    it("rejects a bad or repeated function, and a monitor that matches on nothing", () => {
      const codes = (m: unknown) =>
        errorsOf(compile([team("acme", [m as ReturnType<typeof monitor>])], MAINNET)).map((e) => e.code);
      assert.deepEqual(codes(monitor({ events: undefined, functions: ["function sweep(address, uint256 amount)"] })), [
        "invalid_function",
      ]);
      assert.deepEqual(codes(monitor({ events: undefined, functions: ["event Swept(uint256 amount)"] })), [
        "invalid_function",
      ]);
      assert.deepEqual(
        codes(monitor({ events: undefined, functions: [SWEEP, "function sweep(address a, address b, uint256 c)"] })),
        ["invalid_function"],
      );
      assert.deepEqual(codes(monitor({ events: undefined })), ["invalid_monitor"]);
      assert.deepEqual(codes(monitor({ addresses: ["0x00000000000000000000000000000000000000aa"] })), [
        "invalid_monitor",
      ]);
      assert.deepEqual(codes(monitor({ address: undefined, addresses: [] })), ["invalid_address"]);
      assert.deepEqual(
        codes(
          monitor({ events: undefined, transaction: { status: "any", expression: null }, expression: "value > 1" }),
        ),
        ["invalid_expression"],
      );
    });
  });

  describe("determinism and versions", () => {
    it("produces byte-identical snapshots for the same input, whatever the team order", () => {
      const a = team("acme", [monitor(), monitor({ name: "Second" })]);
      const b = team("globex", [monitor({ name: "Other" })]);
      const first = snapshotOf(compile([a, b], MAINNET, { previousVersion: "v3" }));
      const again = snapshotOf(compile([a, b], MAINNET, { previousVersion: "v3" }));
      const swapped = snapshotOf(compile([b, a], MAINNET, { previousVersion: "v3" }));
      assert.deepEqual(again, first);
      assert.deepEqual(swapped, first);
      assert.deepEqual(Object.keys(first.files), Object.keys(first.files).toSorted());
    });

    it("numbers versions monotonically", () => {
      assert.equal(nextVersion(null), "v1");
      assert.equal(nextVersion(undefined), "v1");
      assert.equal(nextVersion("v1"), "v2");
      assert.equal(nextVersion("v99"), "v100");
      for (const bad of ["boot", "v0", "v01", "3", "v2.tmp", ""])
        assert.throws(() => nextVersion(bad), /not of the form/);
    });

    it("refuses to compile for a chain that is not configured", () => {
      assert.throws(() => compile([], "base", { configuredChains: [MAINNET] }), /not one of the configured chains/);
    });
  });

  describe("rejections", () => {
    it("rejects names that differ only in case or surrounding spaces, never renaming", () => {
      const errors = errorsOf(
        compile(
          [team("acme", [monitor({ name: "USDC large" }), monitor({ name: " usdc LARGE " }), monitor()])],
          MAINNET,
        ),
      );
      assert.deepEqual(
        errors.map((e) => [e.team, e.monitor, e.index, e.code]),
        [
          ["acme", "USDC large", 0, "name_collision"],
          ["acme", " usdc LARGE ", 1, "name_collision"],
        ],
      );
      assert.match(errors[0].reason, /clashes with monitor 2 \(" usdc LARGE "\)/);
    });

    it("rejects names that map to the same file name", () => {
      const errors = errorsOf(compile([team("acme", [monitor({ name: "a-b" }), monitor({ name: "a_b" })])], MAINNET));
      assert.deepEqual(
        errors.map((e) => [e.monitor, e.code]),
        [
          ["a-b", "filename_collision"],
          ["a_b", "filename_collision"],
        ],
      );
      assert.match(errors[0].reason, /same file name \(acme_a_b\)/);
    });

    it("finds every collision before excluding anything, so no group member survives", () => {
      // "A-B" and "a-b" clash by name; "A B" clashes with both by file name. Excluding the name pair first must
      // not let "A B" through.
      const { snapshot, errors } = compile(
        [team("acme", [monitor({ name: "A-B" }), monitor({ name: "a-b" }), monitor({ name: "A B" }), monitor()])],
        MAINNET,
      );
      assert.deepEqual(
        snapshot.monitors.map((m) => m.monitor),
        ["Bridge paused"],
      );
      assert.deepEqual(
        errors.map((e) => [e.monitor, e.code]),
        [
          ["A-B", "filename_collision"],
          ["A-B", "name_collision"],
          ["a-b", "filename_collision"],
          ["a-b", "name_collision"],
          ["A B", "filename_collision"],
        ],
      );
      assert.match(errors[4].reason, /same file name \(acme_a_b\) as monitor 1 \("A-B"\), monitor 2 \("a-b"\)/);
    });

    it("rejects a name with no letters or digits", () => {
      const errors = errorsOf(compile([team("acme", [monitor({ name: "!!!" })])], MAINNET));
      assert.equal(errors[0].code, "invalid_name");
    });

    it("rejects a bad event declaration", () => {
      const errors = errorsOf(
        compile(
          [team("acme", [monitor({ events: ["event Transfer(address indexed, address to, uint256 value)"] })])],
          MAINNET,
        ),
      );
      assert.deepEqual(
        errors.map((e) => [e.team, e.monitor, e.code]),
        [["acme", "Bridge paused", "invalid_event"]],
      );
      assert.match(errors[0].reason, /has no name/);
    });

    it("rejects a monitor with no events, or the same event twice", () => {
      assert.match(errorsOf(compile([team("acme", [monitor({ events: [] })])], MAINNET))[0].reason, /at least one/);
      const twice = ["event Paused(address account)", "event Paused(address who)"];
      assert.match(
        errorsOf(compile([team("acme", [monitor({ events: twice })])], MAINNET))[0].reason,
        /declared twice/,
      );
    });

    it("rejects an expression the default validator cannot parse", () => {
      const errors = errorsOf(compile([team("acme", [monitor({ expression: "account >== 5" })])], MAINNET));
      assert.equal(errors[0].code, "invalid_expression");
      assert.match(errors[0].reason, /does not parse/);
    });

    it("rejects an expression the pluggable validator refuses, and passes it the parsed events", () => {
      const seen: string[] = [];
      const errors = errorsOf(
        compile([team("acme", [monitor({ expression: "account == 0x01" })])], MAINNET, {
          validateExpression: (expr, ctx) => {
            seen.push(`${expr}|${ctx.chain}|${ctx.events.map((e) => e.signature).join(",")}`);
            return "engine says no";
          },
        }),
      );
      assert.deepEqual(seen, ["account == 0x01|ethereum_mainnet|Paused(address)"]);
      assert.deepEqual(errors[0], {
        team: "acme",
        monitor: "Bridge paused",
        index: 0,
        code: "invalid_expression",
        reason: "engine says no",
      });
    });

    it("treats a missing expression as null", () => {
      const m = monitor();
      delete (m as Partial<typeof m>).expression;
      const s = snapshotOf(compile([team("acme", [m])], MAINNET));
      const out = JSON.parse(s.files["monitors/acme_bridge_paused.json"]);
      assert.deepEqual(out.match_conditions.events, [{ signature: "Paused(address)", expression: null }]);
    });

    it("does not call the validator for a null expression", () => {
      const result = compile([team("acme", [monitor()])], MAINNET, {
        validateExpression: () => assert.fail("validator called"),
      });
      assert.deepEqual(result.errors, []);
    });

    it("rejects a monitor for an unconfigured chain", () => {
      const errors = errorsOf(
        compile([team("acme", [monitor(), monitor({ name: "Base", network: "base" })])], MAINNET),
      );
      assert.deepEqual(
        errors.map((e) => [e.monitor, e.index, e.code]),
        [["Base", 1, "unsupported_network"]],
      );
    });

    it("rejects a bad address and compiles depeg, passing its check to the notify script", () => {
      const depeg = {
        type: "depeg",
        pool: "0x3416cf6c708da44db2624d63ea0aaef7113527c6",
        token0_decimals: 6,
        token1_decimals: 6,
        warn_band: [0.995, 1.005],
        critical_band: [0.98, 1.02],
        feeds: ["0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6", "0x3E7d1eAB13ad0104d2750B8863b489D65364e32D"],
      } as const;
      const result = compile(
        [team("acme", [monitor({ address: "0x1234" }), monitor({ name: "Peg", check: depeg as never })])],
        MAINNET,
      );
      assert.deepEqual(
        errorsOf(result).map((e) => [e.index, e.code]),
        [[0, "invalid_address"]],
      );
      const t = JSON.parse(result.snapshot.files["triggers/acme_peg_notify.json"]).acme_peg_notify;
      assert.equal(JSON.parse(t.config.arguments[6]).pool, depeg.pool);
    });

    it("compiles eoa_approval with the EOA filter as its trigger condition, and ships the filter", () => {
      const approvals = monitor({ name: "Approvals", events: [APPROVAL], check: { type: "eoa_approval" } });
      const snapshot = snapshotOf(compile([team("acme", [approvals])], MAINNET));
      const file = JSON.parse(snapshot.files["monitors/acme_approvals.json"]) as { trigger_conditions: unknown };
      assert.deepEqual(file.trigger_conditions, [
        {
          arguments: [],
          language: "Python",
          script_path: `./rules/v1/triggers/scripts/${EOA_APPROVAL_SCRIPT_FILE}`,
          timeout_ms: 15000,
        },
      ]);
      assert.equal(snapshot.files[`triggers/scripts/${EOA_APPROVAL_SCRIPT_FILE}`], bundledEoaApprovalScript());
      // The API passes "" for both scripts, so a plan never reads them from disk.
      const planned = snapshotOf(
        compile([team("acme", [approvals])], MAINNET, { notifyScript: "", eoaApprovalScript: "" }),
      );
      assert.equal(planned.files[`triggers/scripts/${EOA_APPROVAL_SCRIPT_FILE}`], "");
    });

    it("passes a check the notify script runs as the last trigger argument, after the reason or an empty one", () => {
      const frequency = { window_seconds: 60, type: "frequency", threshold: 3 } as const;
      const args = (m: ReturnType<typeof monitor>) => {
        const s = snapshotOf(compile([team("acme", [m], "team_1")], MAINNET));
        const file = JSON.parse(s.files["monitors/acme_bridge_paused.json"]) as { trigger_conditions: unknown[] };
        assert.deepEqual(file.trigger_conditions, []);
        return JSON.parse(s.files["triggers/acme_bridge_paused_notify.json"]).acme_bridge_paused_notify.config
          .arguments as string[];
      };
      assert.deepEqual(args(monitor({ check: frequency })).slice(4), [
        "team_1.ethereum_mainnet.bridge_paused",
        "",
        '{"threshold":3,"type":"frequency","window_seconds":60}',
      ]);
      assert.deepEqual(args(monitor({ check: frequency, reason: "Pauses come in bursts" })).slice(5), [
        "Pauses come in bursts",
        '{"threshold":3,"type":"frequency","window_seconds":60}',
      ]);
    });

    it("compiles rate_limit and supply_change on the Transfer event alone, oracle_change on AnswerUpdated alone", () => {
      const TRANSFER = "event Transfer(address indexed src, address indexed dst, uint256 wad)";
      const ANSWER = "event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt)";
      const rate = {
        type: "rate_limit",
        direction: "mint",
        limit: "1000",
        decimals: 18,
        window_seconds: 3600,
      } as const;
      const supply = { type: "supply_change", percent: 0.05, window_seconds: 3600, decimals: 18 } as const;
      const oracle = { type: "oracle_change", percent: 0.05, window_seconds: 3600, decimals: 8 } as const;
      const result = compile(
        [
          team("acme", [
            monitor({ name: "Mints", events: [TRANSFER], check: rate }),
            monitor({ name: "Supply", events: [TRANSFER], check: supply }),
            monitor({ name: "Answer", events: [ANSWER], check: oracle }),
            monitor({ name: "Rate on Paused", check: rate }),
            monitor({
              name: "Supply plus function",
              events: [TRANSFER],
              functions: ["function pause()"],
              check: supply,
            }),
            monitor({ name: "Oracle on Transfer", events: [TRANSFER], check: oracle }),
          ]),
        ],
        MAINNET,
      );
      assert.deepEqual(
        result.snapshot.monitors.map((m) => m.monitor),
        ["Answer", "Mints", "Supply"],
      );
      assert.deepEqual(
        errorsOf(result).map((e) => [e.index, e.code, e.reason]),
        [
          [
            3,
            "unsupported_check",
            'rate_limit needs exactly the event "event Transfer(address indexed from, address indexed to, uint256 value)" and no functions',
          ],
          [
            4,
            "unsupported_check",
            'supply_change needs exactly the event "event Transfer(address indexed from, address indexed to, uint256 value)" and no functions',
          ],
          [
            5,
            "unsupported_check",
            'oracle_change needs exactly the event "event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt)" and no functions',
          ],
        ],
      );
    });

    it("compiles balance_below and reserve_below on one token, with the reserve function's selector", () => {
      const transfer = "event Transfer(address indexed from, address indexed to, uint256 value)";
      const holder = "0x" + "cc".repeat(20);
      const min = { type: "balance_below", holder, decimals: 6, min: "1000" } as const;
      const reserve = {
        type: "reserve_below",
        holder,
        decimals: 6,
        reserve: "0x" + "dd".repeat(20),
        reserve_function: "totalSupply()",
        reserve_decimals: 18,
        ratio: 0.5,
      } as const;
      const token = "0x" + "ee".repeat(20);
      const result = compile(
        [
          team("acme", [
            monitor({ name: "Floor", events: [transfer], expression: null, check: min }),
            monitor({ name: "Reserve", events: [transfer], expression: null, check: reserve }),
            monitor({
              name: "Two",
              address: undefined,
              addresses: [token, holder],
              events: [transfer],
              expression: null,
              check: min,
            }),
          ]),
        ],
        MAINNET,
      );
      const snapshot = result.snapshot;
      const args = Object.entries(snapshot.files)
        .filter(([f]) => f.startsWith("triggers/") && f.endsWith(".json"))
        .map(([, text]) => JSON.parse((Object.values(JSON.parse(text))[0] as any).config.arguments[6]));
      assert.deepEqual(
        args.sort((a, b) => a.type.localeCompare(b.type)),
        [min, { ...reserve, reserve_selector: "0x18160ddd" }],
      );
      assert.deepEqual(
        errorsOf(result).map((e) => [e.index, e.code, e.reason]),
        [[2, "unsupported_check", "balance_below watches one token: set address, not addresses"]],
      );
    });

    it("refuses a balance check whose expression hides some of the holder's transfers", () => {
      const holder = "0x" + "cC".repeat(20);
      const check = { type: "balance_below", holder, decimals: 6, min: "1" };
      const shape = (expression: string | null, names = ["from", "to"]) =>
        checkShapeError({
          check,
          events: [`event Transfer(address indexed ${names[0]}, address indexed ${names[1]}, uint256 value)`],
          expression,
        });
      const h = holder.toLowerCase();
      for (const e of [null, `from == ${h} OR to == ${h}`, `(to == ${holder}) OR (from == ${holder})`]) {
        assert.equal(shape(e), null, String(e));
      }
      assert.equal(shape(`src == ${h} OR dst == ${h}`, ["src", "dst"]), null);
      for (const e of [
        `from == ${h}`,
        `from == ${h} OR from == ${h}`,
        `from == ${h} AND to == ${h}`,
        `(from == ${h} OR to == ${h}) AND value > 5`,
        `from == ${h} OR to == 0x${"11".repeat(20)}`,
      ]) {
        assert.match(shape(e) ?? "", /must see every transfer/, e);
      }
      const events = ["event Transfer(address indexed from, address indexed to, uint256 value)"];
      const whole = { check, events, expression: null };
      assert.equal(checkShapeError({ ...whole, transaction: { expression: null } }), null);
      assert.match(
        checkShapeError({ ...whole, transaction: { expression: "value > 5" } }) ?? "",
        /transaction.expression/,
      );
    });

    it("ships the EOA filter only in a snapshot with an eoa_approval monitor", () => {
      const snapshot = snapshotOf(compile([team("acme", [monitor()])], MAINNET));
      assert.equal(snapshot.files[`triggers/scripts/${EOA_APPROVAL_SCRIPT_FILE}`], undefined);
    });

    it("refuses eoa_approval on anything but the Approval event alone", () => {
      const check = { type: "eoa_approval" } as const;
      const errors = errorsOf(
        compile(
          [
            team("acme", [
              monitor({ name: "Paused", check }),
              monitor({ name: "Plus function", events: [APPROVAL], functions: ["function pause()"], check }),
              monitor({
                name: "Renamed",
                events: ["event Approval(address indexed o, address indexed s, uint256 v)"],
                check,
              }),
            ]),
          ],
          MAINNET,
        ),
      );
      assert.deepEqual(
        errors.map((e) => [e.index, e.code]),
        [
          [0, "unsupported_check"],
          [1, "unsupported_check"],
          [2, "unsupported_check"],
        ],
      );
    });

    it("rejects bad or duplicate teams as team-level errors", () => {
      const errors = errorsOf(
        compile(
          [
            team("Acme", [monitor()]),
            team("ok", [monitor()], "team id with spaces"),
            team("dup", [monitor()]),
            team("dup", [monitor()]),
          ],
          MAINNET,
        ),
      );
      assert.deepEqual(
        errors.map((e) => [e.team, e.monitor, e.code]),
        [
          ["Acme", null, "invalid_team"],
          ["dup", null, "invalid_team"],
          ["dup", null, "invalid_team"],
          ["ok", null, "invalid_team"],
        ],
      );
    });

    it("reports every error with its team, monitor and index", () => {
      const good = spikeTeam();
      const bad = team("globex", [monitor({ expression: "nope ==" }), monitor({ name: "x", address: "nope" })]);
      const result = compile([good, bad], MAINNET);
      assert.deepEqual(
        result.errors.map((e) => [e.team, e.monitor, e.index, e.code]),
        [
          ["globex", "Bridge paused", 0, "invalid_expression"],
          ["globex", "x", 1, "invalid_address"],
        ],
      );
    });
  });
});
