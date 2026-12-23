// Checks a monitor's expression before it reaches the engine. One expression the engine cannot parse makes it
// reject the whole snapshot, every team's monitors included, so anything accepted here must be accepted there.
// Where the engine's behaviour is not established by a test, this refuses.
//
// The language, as test/compiler/expression.test.ts and the recorded verdicts in test/fixtures/engine-parity.json
// establish it:
//
//   expression  one or more comparisons joined by AND / OR, with parentheses anywhere a comparison may stand
//   comparison  <reference> <operator> <literal>
//   reference   a name or a number, then any mix of ".name", ".number" and "[index]"
//   operator    == != >= <= > <, or contains, starts_with, ends_with
//   literal     true, false, a signed decimal number, a quoted string, or a bare word such as 0xAb or abc-def
//
// Word operators and AND / OR ignore ASCII case. Only spaces and tabs separate tokens.
//
// Nothing here needs a syntax tree: only whether the text is well formed, how deep its parentheses go, and which
// names it reads. So it is a scan from left to right that alternates between two states, "a comparison must start
// here" and "a comparison has just ended", with a counter for the open parentheses. It does not recurse.

import type { ParsedEvent, ParsedFunction } from "./event.js";

/** What an expression is checked against. */
export interface ExpressionContext {
  /** The monitor's events. The engine evaluates the expression against each one that matches. */
  events: readonly ParsedEvent[];
  /** The monitor's functions, if it has any. The same expression applies to each. */
  functions?: readonly ParsedFunction[];
  /** The chain being compiled, for validators that ask an engine. */
  chain: string;
}

/** Returns why the expression cannot be used, or null when it can. */
export type ExpressionValidator = (expression: string, context: ExpressionContext) => string | null;

/** Parentheses may nest this deep. The engine allows more; no monitor needs it. */
export const MAX_NESTING = 32;

/** `variables` holds the first name of each reference, once each, in order of appearance. */
export type ExpressionParse = { ok: true; variables: string[] } | { ok: false; reason: "syntax" | "too_deep" };

/** The engine holds an array index in an unsigned 64-bit integer. */
const MAX_INDEX = 2n ** 64n - 1n;

/** Words that cannot be a reference's first name or a bare-word literal, in any case. */
const RESERVED = new Set(["and", "or", "true", "false", "contains", "starts_with", "ends_with"]);

// Sticky patterns, each tried only at the scanner's position. `i` without `u` folds ASCII letters only among the
// letters used here, so look-alikes such as the Kelvin sign never match.
const BLANK = /[ \t]*/y;
// A number in a reference must end at a character that cannot continue a name.
const REFERENCE =
  /([A-Za-z_][A-Za-z0-9_]*|[0-9]+(?![A-Za-z0-9_]))((?:\.(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+(?![A-Za-z0-9_]))|\[[0-9]+\])*)/y;
const OPERATOR = /[=!<>]=|[<>]|contains|starts_with|ends_with/iy;
const CONNECTIVE = /and|or/iy;
const QUOTED = /'(?:[^'\\\r\n]|\\['\\])*'|"(?:[^"\\\r\n]|\\["\\])*"/y;
const WORD = /[A-Za-z0-9_][A-Za-z0-9_-]*/y;
const DECIMAL = /[+-]?[0-9]+(?:\.[0-9]+)?/y;
/** What may not follow an unquoted literal: it would make the literal a different, unknown token. */
const LITERAL_TAIL = /[^ \t)]/y;

class Scanner {
  private at = 0;

  constructor(private readonly text: string) {}

  /** Consumes `pattern` at the current position, or returns null and stays put. */
  take(pattern: RegExp): RegExpExecArray | null {
    pattern.lastIndex = this.at;
    const match = pattern.exec(this.text);
    if (match !== null) this.at = pattern.lastIndex;
    return match;
  }

  sees(pattern: RegExp): boolean {
    pattern.lastIndex = this.at;
    return pattern.test(this.text);
  }

  takeChar(char: string): boolean {
    const found = this.text[this.at] === char;
    if (found) this.at += 1;
    return found;
  }

  get done(): boolean {
    return this.at === this.text.length;
  }
}

/** Reads a literal and says whether there was a valid one. */
function takeLiteral(scan: Scanner): boolean {
  let valid: boolean;
  if (scan.take(QUOTED) !== null) {
    valid = true;
  } else {
    const word = scan.take(WORD)?.[0];
    if (word === undefined) {
      valid = scan.take(DECIMAL) !== null;
    } else if (/^[0-9]+$/.test(word)) {
      // The whole part of an unsigned decimal: a fraction may follow.
      valid = !scan.takeChar(".") || scan.take(/[0-9]+/y) !== null;
    } else {
      // Neither a bare hexadecimal prefix nor digits followed by a hyphen ("1-2") is a literal.
      valid =
        word === "true" || word === "false" || !(RESERVED.has(word.toLowerCase()) || /^(0x$|[0-9]+-)/i.test(word));
    }
    valid &&= !scan.sees(LITERAL_TAIL);
  }
  return valid;
}

/** Reads one comparison and returns the name it starts with, or null when there is no valid comparison. */
function takeComparison(scan: Scanner): string | null {
  const reference = scan.take(REFERENCE);
  let name: string | null = null;
  if (reference !== null && !RESERVED.has(reference[1].toLowerCase())) {
    const indices = reference[2].match(/(?<=\[)[0-9]+/g) ?? [];
    if (indices.every((index) => BigInt(index) <= MAX_INDEX)) {
      scan.take(BLANK);
      if (scan.take(OPERATOR) !== null) {
        scan.take(BLANK);
        if (takeLiteral(scan)) name = reference[1];
      }
    }
  }
  return name;
}

/** Whether an expression is well formed, and the names it reads. Never throws. */
export function analyseExpression(expression: string): ExpressionParse {
  const scan = new Scanner(expression);
  const variables = new Set<string>();
  let open = 0;
  let deepest = 0;
  let wellFormed = true;
  let expectComparison = true;

  scan.take(BLANK);
  while (wellFormed && !(scan.done && !expectComparison)) {
    if (expectComparison) {
      if (scan.takeChar("(")) {
        open += 1;
        deepest = Math.max(deepest, open);
      } else {
        const name = takeComparison(scan);
        if (name === null) wellFormed = false;
        else variables.add(name);
        expectComparison = false;
      }
    } else if (scan.takeChar(")")) {
      open -= 1;
      wellFormed = open >= 0;
    } else {
      wellFormed = scan.take(CONNECTIVE) !== null;
      expectComparison = true;
    }
    scan.take(BLANK);
  }

  let result: ExpressionParse;
  if (!wellFormed || open !== 0) result = { ok: false, reason: "syntax" };
  else if (deepest > MAX_NESTING) result = { ok: false, reason: "too_deep" };
  else result = { ok: true, variables: [...variables] };
  return result;
}

/** The names an expression reads, or null when it cannot be used. */
export function parseExpression(expression: string): string[] | null {
  const parsed = analyseExpression(expression);
  return parsed.ok ? parsed.variables : null;
}

/** The checks every expression gets, whatever it is evaluated against: the reason it fails, or its names. */
function readNames(expression: string, label: string): { reason: string } | { names: string[] } {
  let result: { reason: string } | { names: string[] };
  if (expression.trim() === "") {
    result = { reason: `${label} must not be empty; use null for no condition` };
  } else {
    const parsed = analyseExpression(expression);
    if (parsed.ok) result = { names: parsed.variables };
    else if (parsed.reason === "too_deep")
      result = { reason: `${label} nests parentheses more than ${MAX_NESTING} deep` };
    else result = { reason: `${label} ${JSON.stringify(expression)} does not parse with the engine's grammar` };
  }
  return result;
}

/**
 * The default validator: the expression must be well formed, and every event and function it is evaluated against
 * must declare every name it reads.
 */
export const grammarValidator: ExpressionValidator = (expression, { events, functions = [] }) => {
  const read = readNames(expression, "expression");
  let reason: string | null = null;
  if ("reason" in read) {
    reason = read.reason;
  } else {
    const targets = [
      ...events.map((e) => ({ label: `event ${e.signature}`, params: e.params })),
      ...functions.map((f) => ({ label: `function ${f.signature}`, params: f.params })),
    ];
    for (const { label, params } of targets) {
      const missing = read.names.find((name) => !params.includes(name));
      if (missing !== undefined) {
        const declared = params.length ? `it declares ${params.join(", ")}` : "it declares no parameters";
        reason ??= `expression refers to ${JSON.stringify(missing)}, which ${label} does not declare; ${declared}`;
      }
    }
  }
  return reason;
};

/** The transaction fields a transaction expression may read. */
export const TRANSACTION_FIELDS = ["value", "from", "to", "hash", "gas_price", "gas_limit", "nonce", "input"];

/** Why a transaction expression cannot be used, or null when it can. */
export function transactionExpressionError(expression: string): string | null {
  const read = readNames(expression, "transaction.expression");
  let reason: string | null = null;
  if ("reason" in read) {
    reason = read.reason;
  } else if (expression.includes("gas_used")) {
    // The whole text counts, so a mention inside quotes is refused too.
    reason =
      "transaction.expression cannot use gas_used: the engine would fetch a receipt for every transaction in every block";
  } else {
    const unknown = read.names.find((name) => !TRANSACTION_FIELDS.includes(name));
    if (unknown !== undefined) {
      reason = `transaction.expression refers to ${JSON.stringify(unknown)}; it may use ${TRANSACTION_FIELDS.join(", ")}`;
    }
  }
  return reason;
}
