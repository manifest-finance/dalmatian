import assert from "node:assert/strict";

import {
  analyseExpression,
  grammarValidator,
  MAX_NESTING,
  parseEvent,
  parseExpression,
  transactionExpressionError,
  type ParsedEvent,
} from "../../src/compiler/index.js";

function event(declaration: string): ParsedEvent {
  const r = parseEvent(declaration);
  assert.ok(r.ok);
  return r.event;
}

const transfer = event("event Transfer(address indexed from, address indexed to, uint256 value)");

describe("parseExpression", () => {
  const valid: [string, string[]][] = [
    ["value >= 1000000000000", ["value"]],
    ["value > 100 AND from == 0x0000000000000000000000000000000000000000", ["value", "from"]],
    ["(value > 1 OR value < -2) and to != 0xAbC", ["value", "to"]],
    ["name == 'it\\'s'", ["name"]],
    ['memo contains "pause"', ["memo"]],
    ["memo STARTS_WITH abc-def", ["memo"]],
    ["flag == true", ["flag"]],
    ["ratio >= 1.5", ["ratio"]],
    ["order.amount > 10", ["order"]],
    ["items[0].to == 0x01", ["items"]],
    ["  value>=1  ", ["value"]],
    ["a == _x", ["a"]],
    ["a == 123abc", ["a"]],
    ["a == 0xab-1", ["a"]],
  ];
  for (const [expr, vars] of valid) {
    it(`accepts ${expr}`, () => assert.deepEqual(parseExpression(expr), vars));
  }

  const invalid = [
    "value >== 5", // the spike's v4 snapshot, which the engine rejected
    "value",
    "value >",
    "> 5",
    "(value > 5",
    "value > 5)",
    "value > 5 AND",
    "value > 5 XOR to == 1",
    "and > 5",
    "value == True",
    "value == 'unterminated",
    "value > 5\nAND to == 1",
    "a == 1-2",
    "a == 1.5abc",
    "a == 1.5.2",
    "12contains 1",
    "'s'x == 1",
    "",
  ];
  for (const expr of invalid) {
    it(`rejects ${JSON.stringify(expr)}`, () => assert.equal(parseExpression(expr), null));
  }
});

describe("grammarValidator", () => {
  const ctx = (events: ParsedEvent[]) => ({ events, chain: "ethereum_mainnet" });

  it("accepts an expression over the event's parameters", () => {
    assert.equal(grammarValidator("value >= 1000000000000", ctx([transfer])), null);
  });

  it("rejects an unparseable expression", () => {
    assert.match(grammarValidator("value >== 5", ctx([transfer]))!, /does not parse with the engine's grammar/);
  });

  it("rejects an empty expression", () => {
    assert.match(grammarValidator("  ", ctx([transfer]))!, /must not be empty/);
  });

  it("rejects a name the event does not declare", () => {
    assert.match(grammarValidator("amount > 5", ctx([transfer]))!, /refers to "amount"/);
  });

  it("requires every event to declare every name, because the engine evaluates per event", () => {
    const approval = event("event Approval(address indexed owner, address indexed spender, uint256 value)");
    assert.equal(grammarValidator("value > 5", ctx([transfer, approval])), null);
    assert.match(
      grammarValidator("value > 5 AND to == 0x01", ctx([transfer, approval]))!,
      /"to", which event Approval\(address,address,uint256\) does not declare/,
    );
  });
});

describe("transactionExpressionError", () => {
  it("accepts the transaction fields", () => {
    assert.equal(transactionExpressionError("value > 1 AND from == 0x01"), null);
  });

  it("refuses gas_used anywhere in the text, also inside quotes", () => {
    for (const expr of [
      "gas_used > 1",
      "input contains 'gas_used'",
      "input == gas_used",
      "value.gas_used > 1",
      "value > 1 AND input != xgas_usedx",
    ]) {
      assert.match(transactionExpressionError(expr) ?? "accepted", /cannot use gas_used/, expr);
    }
  });
});

describe("parser bounds", () => {
  it("accepts array indices up to usize::MAX and rejects larger ones, as the engine does", () => {
    assert.deepEqual(parseExpression("a[18446744073709551615] == 1"), ["a"]);
    assert.equal(parseExpression("a[18446744073709551616] == 1"), null);
    assert.equal(parseExpression(`a[${"9".repeat(200)}] == 1`), null);
  });

  it("matches keywords by ASCII case only", () => {
    assert.deepEqual(parseExpression("x == 1 aNd y == 2"), ["x", "y"]);
    assert.equal(parseExpression("x == 1 \u212aND y == 2"), null); // KELVIN SIGN lowercases to k in JS
  });

  it(`accepts nesting up to ${MAX_NESTING} and refuses deeper with a specific reason`, () => {
    const nest = (n: number) => "(".repeat(n) + "a == 1" + ")".repeat(n);
    assert.ok(analyseExpression(nest(MAX_NESTING)).ok);
    assert.deepEqual(analyseExpression(nest(MAX_NESTING + 1)), { ok: false, reason: "too_deep" });
    assert.match(grammarValidator(nest(MAX_NESTING + 1), { events: [], chain: "x" })!, /more than 32 deep/);
  });

  it("never throws within the API's 2,048-character limit", () => {
    const inputs = [
      "(".repeat(2048),
      "(".repeat(1021) + "a == 1" + ")".repeat(1021),
      "((((((((((".repeat(204) + "a",
      "a == 1 AND ".repeat(186) + "a == 1",
      "a" + ".b".repeat(1023) + " == 1",
      "a" + "[0]".repeat(682) + " == 1",
    ];
    for (const input of inputs) {
      assert.ok(input.length <= 2048 + 6);
      assert.doesNotThrow(() => analyseExpression(input));
    }
    assert.ok(analyseExpression("a == 1 AND ".repeat(186) + "a == 1").ok);
  });
});
