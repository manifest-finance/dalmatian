import assert from "node:assert/strict";

import { parseEvent, parseFunction } from "../../src/compiler/index.js";

function ok(declaration: string) {
  const r = parseEvent(declaration);
  assert.ok(r.ok, `expected ${declaration} to parse: ${!r.ok && r.reason}`);
  return r.event;
}

function rejects(declaration: string, pattern: RegExp) {
  const r = parseEvent(declaration);
  assert.ok(!r.ok, `expected ${declaration} to be rejected`);
  assert.match(r.reason, pattern);
}

describe("parseEvent", () => {
  it("builds the spec entry and canonical signature for an ERC-20 Transfer", () => {
    const e = ok("event Transfer(address indexed from, address indexed to, uint256 value)");
    assert.equal(e.signature, "Transfer(address,address,uint256)");
    assert.deepEqual(e.params, ["from", "to", "value"]);
    assert.deepEqual(e.spec, {
      type: "event",
      name: "Transfer",
      anonymous: false,
      inputs: [
        { name: "from", type: "address", internalType: "address", indexed: true },
        { name: "to", type: "address", internalType: "address", indexed: true },
        { name: "value", type: "uint256", internalType: "uint256", indexed: false },
      ],
    });
  });

  it("canonicalises uint and int to their 256-bit forms", () => {
    const e = ok("event A(uint x, int y, uint8[] z)");
    assert.equal(e.signature, "A(uint256,int256,uint8[])");
    assert.equal(e.spec.inputs[0].type, "uint256");
  });

  it("expands inline tuples into component types in the signature", () => {
    const e = ok("event Batch((uint256 amount, address to)[] indexed items, bytes32 id)");
    assert.equal(e.signature, "Batch((uint256,address)[],bytes32)");
    assert.deepEqual(e.spec.inputs[0], {
      name: "items",
      type: "tuple[]",
      internalType: "tuple[]",
      indexed: true,
      components: [
        { name: "amount", type: "uint256", internalType: "uint256" },
        { name: "to", type: "address", internalType: "address" },
      ],
    });
  });

  it("accepts irregular spacing", () => {
    const e = ok("  event   Upgraded ( address  indexed   implementation ,uint256 [] ids )  ");
    assert.equal(e.signature, "Upgraded(address,uint256[])");
    assert.equal(e.declaration, "  event   Upgraded ( address  indexed   implementation ,uint256 [] ids )  ");
  });

  it("accepts an event with no parameters", () => {
    assert.equal(ok("event Paused()").signature, "Paused()");
  });

  it("rejects unnamed parameters, since expressions refer to names", () => {
    rejects(
      "event Transfer(address indexed, address indexed to, uint256 value)",
      /parameter 1 \(address\) has no name/,
    );
  });

  it("rejects anonymous events, which have no topic0", () => {
    rejects("event Transfer(address indexed from, uint256 value) anonymous", /anonymous/);
  });

  it("rejects struct names, which cannot be expanded without their definition", () => {
    rejects("event Settled(Order order)", /not a valid Solidity event declaration.*inline as tuples/);
  });

  it("rejects non-events and malformed declarations", () => {
    rejects("function transfer(address to, uint256 value)", /must look like "event Name/);
    rejects("Transfer(address from)", /must look like "event Name/);
    rejects("event Transfer(address from", /not a valid Solidity event declaration/);
    rejects("event Transfer(adress from)", /not a valid Solidity event declaration/);
  });

  it("rejects duplicate parameter names", () => {
    rejects("event A(uint256 x, uint256 x)", /declares parameter "x" twice/);
  });
});

describe("parseFunction", () => {
  it("keeps the name and inputs only: mutability and returns do not change the selector", () => {
    const r = parseFunction("function  sweep( address token,uint amount ) external payable returns (bool)");
    assert.ok(r.ok);
    assert.equal(r.fn.signature, "sweep(address,uint256)");
    assert.deepEqual(r.fn.params, ["token", "amount"]);
    assert.deepEqual(r.fn.spec, {
      type: "function",
      name: "sweep",
      inputs: [
        { name: "token", type: "address", internalType: "address" },
        { name: "amount", type: "uint256", internalType: "uint256" },
      ],
      outputs: [],
      stateMutability: "nonpayable",
    });
  });

  it("expands an inline tuple in the signature", () => {
    const r = parseFunction("function fill((address maker, uint256 amount) order, bytes sig)");
    assert.ok(r.ok);
    assert.equal(r.fn.signature, "fill((address,uint256),bytes)");
  });

  it("rejects an event, an unnamed or repeated parameter, and what is not Solidity", () => {
    for (const [declaration, pattern] of [
      ["event Swept(uint256 amount)", /must look like/],
      ["function sweep(address, uint256 amount)", /has no name/],
      ["function sweep(address a, uint256 a)", /twice/],
      ["function sweep(notatype a)", /not a valid Solidity function declaration/],
    ] as const) {
      const r = parseFunction(declaration);
      assert.ok(!r.ok, declaration);
      assert.match(r.reason, pattern);
    }
  });
});
