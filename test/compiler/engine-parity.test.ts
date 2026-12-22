// The expression check against verdicts recorded from the real engine's rule loader (test/fixtures/engine-parity.json).
// The fixture was recorded once. Its generator links the engine, which is not in this repository, and is not published,
// so the verdicts cannot be regenerated from here.
//
// Safety rule: anything the compiler accepts, the engine accepts; otherwise one monitor would make the engine
// reject the whole snapshot. The only allowed difference is the other way round, and it must be one of the
// documented deliberate refusals (nesting deeper than MAX_NESTING).

import assert from "node:assert/strict";

import { analyseExpression, MAX_NESTING } from "../../src/compiler/index.js";
import { fixture } from "./helpers.js";

interface Case {
  expression: string;
  engine: boolean;
}

const corpus = JSON.parse(fixture("../engine-parity.json")) as { engine: string; cases: Case[] };

describe(`engine parity (${corpus.engine}, ${corpus.cases.length} cases)`, () => {
  it("never accepts an expression the engine rejects", () => {
    const unsafe = corpus.cases.filter((c) => !c.engine && analyseExpression(c.expression).ok);
    assert.deepEqual(unsafe, []);
  });

  it("rejects what the engine accepts only for documented reasons", () => {
    const stricter = corpus.cases
      .filter((c) => c.engine && !analyseExpression(c.expression).ok)
      .map((c) => ({ expression: c.expression, parse: analyseExpression(c.expression) }));
    assert.deepEqual(
      stricter.filter((s) => !(!s.parse.ok && s.parse.reason === "too_deep")),
      [],
    );
  });

  it("covers both verdicts, the usize index bound and the nesting bound", () => {
    const by = (e: string) => corpus.cases.find((c) => c.expression === e);
    assert.ok(corpus.cases.filter((c) => c.engine).length > 100);
    assert.equal(by("a[18446744073709551615] == 1")?.engine, true);
    assert.equal(by("a[18446744073709551616] == 1")?.engine, false);
    assert.equal(by("x == 1 KND y == 2")?.engine, false);
    const deep = "(".repeat(MAX_NESTING + 1) + "a == 1" + ")".repeat(MAX_NESTING + 1);
    assert.equal(by(deep)?.engine, true);
  });
});
