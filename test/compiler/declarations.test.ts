// Function declarations across teams (src/compiler/declarations.ts): the plan-time check and live declarations.
import assert from "node:assert/strict";

import {
  canonicalDeclaration,
  changedFunctionAddresses,
  compile,
  crossTeamFunctionErrors,
  functionDeclarations,
  introducesFunctions,
  liveFunctions,
  mergeStoredFunctions,
  othersInIndex,
  parseFunction,
  teamShareBytes,
  withTeamFunctions,
  type FunctionDeclarations,
  type SharedFunctions,
} from "../../src/compiler/index.js";
import type { Monitor } from "../../src/compiler/types.js";
import { monitor, team } from "./helpers.js";

const MAINNET = "ethereum_mainnet";
const SHARED = "0x1111111111111111111111111111111111111111";
const SWEEP = "function sweep(address token, address to)";
const RENAMED = "function sweep(address a, address b)";
const fnMonitor = (name: string, functions: string[], extra: Partial<Monitor> = {}) =>
  monitor({ name, address: SHARED, events: undefined, functions, ...extra });
const declared = (...monitors: Monitor[]) =>
  monitors.map(functionDeclarations).filter((d): d is FunctionDeclarations => d !== null);

describe("cross-team function declarations", () => {
  describe("crossTeamFunctionErrors", () => {
    it("refuses a new declaration another team has with different names, on the same network and address only", () => {
      const others = declared(fnMonitor("Theirs", [SWEEP]));
      assert.deepEqual(
        crossTeamFunctionErrors([fnMonitor("Mine", [RENAMED])], [], others).map((e) => [e.index, e.monitor]),
        [[0, "Mine"]],
      );
      // The address in another case is the same address.
      assert.equal(
        crossTeamFunctionErrors(
          [fnMonitor("Mine", [RENAMED], { address: SHARED.toUpperCase().replace("0X", "0x") })],
          [],
          others,
        ).length,
        1,
      );
      assert.deepEqual(crossTeamFunctionErrors([fnMonitor("Mine", [SWEEP])], [], others), []);
      assert.deepEqual(crossTeamFunctionErrors([fnMonitor("Mine", [RENAMED], { network: "base" })], [], others), []);
      assert.deepEqual(
        crossTeamFunctionErrors(
          [fnMonitor("Mine", [RENAMED], { address: undefined, addresses: [SHARED.replace(/1$/, "2")] })],
          [],
          others,
        ),
        [],
      );
    });

    it("checks every address of a monitor over several", () => {
      const others = declared(fnMonitor("Theirs", [SWEEP]));
      const mine = fnMonitor("Mine", [RENAMED], {
        address: undefined,
        addresses: ["0x2222222222222222222222222222222222222222", SHARED],
      });
      assert.match(crossTeamFunctionErrors([mine], [], others)[0].message, new RegExp(SHARED));
    });

    it("never refuses what the team already has stored with the same names", () => {
      const others = declared(fnMonitor("Theirs", [RENAMED]));
      const stored = [fnMonitor("Mine", [SWEEP])];
      assert.deepEqual(crossTeamFunctionErrors([fnMonitor("Renamed monitor", [SWEEP])], stored, others), []);
      // Changing the names is a new declaration.
      assert.equal(
        crossTeamFunctionErrors([fnMonitor("Mine", ["function sweep(address x, address y)"])], stored, others).length,
        1,
      );
    });

    it("counts distinct signatures across teams toward the budget and refuses only monitors adding new ones", () => {
      const fns = (from: number, n: number) => Array.from({ length: n }, (_, i) => `function f${from + i}(uint256 x)`);
      const others = declared(fnMonitor("Theirs", fns(0, 63)));
      assert.deepEqual(crossTeamFunctionErrors([fnMonitor("Mine", fns(63, 1))], [], others), []);
      assert.deepEqual(
        crossTeamFunctionErrors(
          [fnMonitor("Mine", fns(63, 1)), fnMonitor("Reuse", fns(0, 3)), fnMonitor("Two", fns(64, 1))],
          [],
          others,
        ).map((e) => e.monitor),
        ["Mine", "Two"],
      );
      // An address already over the budget (a race) does not block a set that adds nothing to it.
      const over = declared(fnMonitor("Theirs", fns(0, 70)));
      assert.deepEqual(crossTeamFunctionErrors([fnMonitor("Mine", fns(0, 2))], [], over), []);
    });

    it("skips declarations it cannot parse, which the compiler reports on its own", () => {
      const others = declared(fnMonitor("Theirs", ["sweep(address,address)"]));
      assert.deepEqual(crossTeamFunctionErrors([fnMonitor("Mine", [RENAMED, "nonsense"])], [], others), []);
    });
  });

  describe("only enabled monitors", () => {
    it("ignores another team's disabled declaration", () => {
      const others = declared(fnMonitor("Theirs", [SWEEP], { enabled: false }));
      assert.deepEqual(others, []);
      assert.deepEqual(crossTeamFunctionErrors([fnMonitor("Mine", [RENAMED])], [], others), []);
    });

    it("does not protect the team's own disabled declaration, so enabling it is checked", () => {
      const others = declared(fnMonitor("Theirs", [RENAMED]));
      const stored = [fnMonitor("Mine", [SWEEP], { enabled: false })];
      assert.equal(introducesFunctions([fnMonitor("Mine", [SWEEP])], stored), true);
      assert.equal(crossTeamFunctionErrors([fnMonitor("Mine", [SWEEP])], stored, others).length, 1);
      // Disabling it again introduces nothing and is not checked.
      assert.equal(introducesFunctions(stored, stored), false);
      assert.deepEqual(crossTeamFunctionErrors(stored, [], others), []);
    });
  });

  describe("per-team cap on one address", () => {
    const fns = (from: number, n: number) => Array.from({ length: n }, (_, i) => `function f${from + i}(uint256 x)`);

    it("refuses the 17th distinct function one team declares on an address, on any of its monitors", () => {
      assert.deepEqual(crossTeamFunctionErrors([fnMonitor("A", fns(0, 16))], [], []), []);
      assert.deepEqual(
        crossTeamFunctionErrors([fnMonitor("A", fns(0, 10)), fnMonitor("B", fns(10, 7))], [], []).map((e) => e.monitor),
        ["A", "B"],
      );
      // Another address, or a disabled monitor, does not count.
      const elsewhere = { address: "0x2222222222222222222222222222222222222222" };
      assert.deepEqual(
        crossTeamFunctionErrors([fnMonitor("A", fns(0, 16)), fnMonitor("B", fns(16, 1), elsewhere)], [], []),
        [],
      );
      assert.deepEqual(
        crossTeamFunctionErrors([fnMonitor("A", fns(0, 16)), fnMonitor("B", fns(16, 1), { enabled: false })], [], []),
        [],
      );
    });

    it("keeps what a team already has stored over the cap, but refuses adding to it", () => {
      const stored = [fnMonitor("A", fns(0, 20))];
      assert.deepEqual(crossTeamFunctionErrors([fnMonitor("A", fns(0, 20))], stored, []), []);
      assert.deepEqual(
        crossTeamFunctionErrors([fnMonitor("A", fns(0, 20)), fnMonitor("B", fns(20, 1))], stored, []).map(
          (e) => e.monitor,
        ),
        ["B"],
      );
    });
  });

  it("introducesFunctions is true only for a declaration the stored set lacks", () => {
    const stored = [fnMonitor("A", [SWEEP]), monitor({ name: "Events" })];
    assert.equal(introducesFunctions([monitor({ name: "Events" })], stored), false);
    assert.equal(introducesFunctions([fnMonitor("B", [SWEEP])], stored), false);
    assert.equal(introducesFunctions([fnMonitor("A", [RENAMED])], stored), true);
    assert.equal(introducesFunctions([fnMonitor("A", [SWEEP], { address: SHARED.replace(/1$/, "3") })], stored), true);
  });

  describe("the shared declaration index", () => {
    const OTHER = "0x2222222222222222222222222222222222222222";
    const empty = (address = SHARED): SharedFunctions => ({ network: MAINNET, address, version: 0, declarations: {} });

    it("changes only the addresses whose declarations differ", () => {
      const stored = [fnMonitor("A", [SWEEP]), fnMonitor("B", ["function pause()"], { address: OTHER })];
      assert.deepEqual(changedFunctionAddresses(stored, stored), []);
      // A rename, another severity or a declaration with the same names written differently changes nothing.
      assert.deepEqual(
        changedFunctionAddresses(stored, [
          fnMonitor("Renamed", ["function sweep(address  token, address to)"], { severity: "INFO" }),
          fnMonitor("B", ["function pause()"], { address: OTHER.toUpperCase().replace("0X", "0x") }),
        ]),
        [],
      );
      assert.deepEqual(
        changedFunctionAddresses(stored, [fnMonitor("A", [RENAMED]), stored[1]]).map((k) => k.address),
        [SHARED],
      );
      assert.deepEqual(
        changedFunctionAddresses(stored, [{ ...stored[0], enabled: false }]).map((k) => k.address),
        [SHARED, OTHER],
      );
    });

    it("replaces the team's declarations in an entry and drops those no team holds", () => {
      const [first] = withTeamFunctions([empty()], "acme", [fnMonitor("A", [SWEEP])]);
      assert.deepEqual(first.declarations, { "sweep(address,address) token,to": { text: SWEEP, teams: ["acme"] } });
      const [both] = withTeamFunctions([first], "globex", [
        fnMonitor("B", ["function sweep(address token, address to)"]),
      ]);
      assert.deepEqual(both.declarations["sweep(address,address) token,to"].teams, ["acme", "globex"]);
      assert.deepEqual(othersInIndex([both], "acme"), [{ network: MAINNET, addresses: [SHARED], functions: [SWEEP] }]);
      const [released] = withTeamFunctions([both], "acme", []);
      assert.deepEqual(released.declarations["sweep(address,address) token,to"].teams, ["globex"]);
      assert.deepEqual(withTeamFunctions([released], "globex", [])[0].declarations, {});
      assert.deepEqual(othersInIndex([released], "globex"), []);
    });

    it("rebuilds a declaration canonically, so it parses back to the same signature and names", () => {
      for (const text of [
        "function   sweep( address  token ,address to )",
        "function settle((address token, uint256 amount)[] orders, address to)",
        "function pause()",
      ]) {
        const parsed = parseFunction(text);
        assert.ok(parsed.ok);
        const canonical = canonicalDeclaration(parsed.fn.spec);
        const again = parseFunction(canonical);
        assert.ok(again.ok, canonical);
        assert.deepEqual([again.fn.signature, again.fn.params], [parsed.fn.signature, parsed.fn.params]);
        assert.ok(!/\s{2}|\( | \)| ,/.test(canonical), canonical);
      }
    });

    it("counts a team's share of an entry from the declarations it holds", () => {
      const [entry] = withTeamFunctions([empty()], "acme", [fnMonitor("A", [SWEEP, "function pause()"])]);
      const [both] = withTeamFunctions([entry], "globex", [fnMonitor("B", ["function pause()"])]);
      assert.ok(teamShareBytes(both, "acme") > teamShareBytes(both, "globex"));
      assert.equal(teamShareBytes(both, "initech"), 0);
    });

    it("merges stored monitors into an entry by union, enabled monitors only", () => {
      const merged = mergeStoredFunctions(empty(), [
        { slug: "acme", monitors: [fnMonitor("A", [SWEEP])] },
        { slug: "globex", monitors: [fnMonitor("B", [RENAMED]), fnMonitor("C", [SWEEP], { enabled: false })] },
      ]);
      assert.deepEqual(
        Object.entries(merged.declarations).map(([k, d]) => [k, d.teams]),
        [
          ["sweep(address,address) token,to", ["acme"]],
          ["sweep(address,address) a,b", ["globex"]],
        ],
      );
      assert.deepEqual(
        mergeStoredFunctions(merged, [{ slug: "acme", monitors: [] }]).declarations,
        merged.declarations,
      );
    });
  });

  describe("liveFunctions", () => {
    it("reads each address's function declarations from a snapshot, tuples included", () => {
      const tuple = "function settle((address token, uint256 amount) order, address to)";
      const { snapshot } = compile(
        [
          team("acme", [fnMonitor("A", [SWEEP, tuple])]),
          team("globex", [monitor({ name: "Events" }), fnMonitor("B", [SWEEP])]),
        ],
        MAINNET,
      );
      assert.deepEqual(
        [...liveFunctions(snapshot.files)].map(([a, m]) => [a, [...m]]),
        [
          [
            SHARED,
            [
              ["settle((address,uint256),address)", "order,to"],
              ["sweep(address,address)", "token,to"],
            ],
          ],
        ],
      );
    });

    it("skips files and entries it cannot read", () => {
      assert.equal(
        liveFunctions({
          "monitors/x.json": "{not json",
          "monitors/y.json": JSON.stringify({ addresses: [{ address: 7 }, { address: SHARED, contract_spec: [{}] }] }),
          "triggers/z.json": "{}",
        }).size,
        0,
      );
    });
  });
});
