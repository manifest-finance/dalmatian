// Event and function declarations → engine contract-spec entries and canonical signatures.
//
// A monitor names its events as Solidity declarations ("event Transfer(address indexed from, ...)"). The engine
// needs an ABI entry per event (its `contract_spec`) and the canonical signature it matches on
// ("Transfer(address,address,uint256)"). Building the ABI from the declaration means a proxy needs no
// implementation-ABI lookup. Parsing is abitype's human-readable ABI parser; the rules below are the ones the
// engine needs.

import { parseAbiItem, type AbiEvent, type AbiFunction, type AbiParameter } from "abitype";

/** One input of an engine contract-spec event entry. Keys are sorted when serialised. */
export interface SpecParam {
  name: string;
  type: string;
  internalType: string;
  indexed?: boolean;
  components?: SpecParam[];
}

export interface SpecEvent {
  type: "event";
  name: string;
  anonymous: false;
  inputs: SpecParam[];
}

export interface ParsedEvent {
  /** The declaration as the team wrote it. */
  declaration: string;
  /** Canonical signature, e.g. "Transfer(address,address,uint256)": structs expanded, `uint` as `uint256`. */
  signature: string;
  /** The engine contract-spec entry. */
  spec: SpecEvent;
  /** Top-level parameter names, which an expression may refer to. */
  params: string[];
}

export type EventParseResult = { ok: true; event: ParsedEvent } | { ok: false; reason: string };

/** Collapse whitespace so the parser accepts any spacing a person might write. */
function normalise(declaration: string): string {
  return declaration
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\s*([(),[\]])/g, "$1")
    .replace(/([(,[])\s+/g, "$1")
    .replace(/,/g, ", ");
}

function canonicalType(p: AbiParameter): string {
  if (p.type.startsWith("tuple")) {
    const components = (p as { components?: readonly AbiParameter[] }).components ?? [];
    return `(${components.map(canonicalType).join(",")})${p.type.slice("tuple".length)}`;
  }
  return p.type;
}

function specParam(p: AbiParameter, top: boolean): SpecParam {
  const out: SpecParam = { name: p.name ?? "", type: p.type, internalType: p.type };
  if (top) out.indexed = (p as { indexed?: boolean }).indexed === true;
  const components = (p as { components?: readonly AbiParameter[] }).components;
  if (components) out.components = components.map((c) => specParam(c, false));
  return out;
}

/**
 * The part events and functions share: parse the normalised declaration with abitype, require every
 * parameter to have a name of its own, and build the canonical signature.
 */
function parseDeclaration<K extends "event" | "function">(
  kind: K,
  declaration: string,
  text: string,
):
  | { ok: true; item: K extends "event" ? AbiEvent : AbiFunction; signature: string; params: string[] }
  | {
      ok: false;
      reason: string;
    } {
  const quoted = JSON.stringify(declaration);
  let item: AbiEvent | AbiFunction;
  try {
    const parsed = parseAbiItem(text);
    if (parsed.type !== kind)
      return {
        ok: false,
        reason: `${kind} ${quoted} is not ${kind === "event" ? "an event" : "a function"} declaration`,
      };
    item = parsed as AbiEvent | AbiFunction;
  } catch (e) {
    const err = e as { shortMessage?: string; details?: string; message?: string };
    const why = [err.shortMessage ?? err.message?.split("\n")[0], err.details].filter(Boolean).join(" ");
    return {
      ok: false,
      reason: `${kind} ${quoted} is not a valid Solidity ${kind} declaration (${why}); struct types must be written inline as tuples`,
    };
  }

  const params: string[] = [];
  for (const [i, input] of item.inputs.entries()) {
    if (!input.name) {
      return {
        ok: false,
        reason: `${kind} ${quoted} parameter ${i + 1} (${input.type}) has no name; expressions refer to parameters by name`,
      };
    }
    if (params.includes(input.name)) {
      return { ok: false, reason: `${kind} ${quoted} declares parameter "${input.name}" twice` };
    }
    params.push(input.name);
  }
  const signature = `${item.name}(${item.inputs.map(canonicalType).join(",")})`;
  return { ok: true, item: item as K extends "event" ? AbiEvent : AbiFunction, signature, params };
}

export function parseEvent(declaration: string): EventParseResult {
  const quoted = JSON.stringify(declaration);
  const text = normalise(declaration);
  if (!/^event [A-Za-z_$][A-Za-z0-9_$]*\(/.test(text)) {
    return { ok: false, reason: `event ${quoted} must look like "event Name(type name, ...)"` };
  }
  if (/\)\s*anonymous$/.test(text)) {
    return { ok: false, reason: `event ${quoted} is anonymous; anonymous events have no topic0 and cannot be matched` };
  }
  const parsed = parseDeclaration("event", declaration, text);
  if (!parsed.ok) return parsed;
  const spec: SpecEvent = {
    type: "event",
    name: parsed.item.name,
    anonymous: false,
    inputs: parsed.item.inputs.map((p) => specParam(p, true)),
  };
  return { ok: true, event: { declaration, signature: parsed.signature, spec, params: parsed.params } };
}

/** An engine contract-spec function entry. The engine matches on the selector, which needs only name and inputs. */
export interface SpecFunction {
  type: "function";
  name: string;
  inputs: SpecParam[];
  outputs: [];
  stateMutability: "nonpayable";
}

export interface ParsedFunction {
  /** The declaration as the team wrote it. */
  declaration: string;
  /** Canonical signature, e.g. "sweep(address,address,uint256)", as the engine derives it from the spec. */
  signature: string;
  spec: SpecFunction;
  /** Parameter names, which an expression may refer to. */
  params: string[];
}

export type FunctionParseResult = { ok: true; fn: ParsedFunction } | { ok: false; reason: string };

/**
 * Function declaration → contract-spec entry and canonical signature. Only the name and the inputs are
 * kept: mutability and return types do not change the selector, and the engine decodes inputs only.
 */
export function parseFunction(declaration: string): FunctionParseResult {
  const text = normalise(declaration);
  if (!/^function [A-Za-z_$][A-Za-z0-9_$]*\(/.test(text)) {
    return {
      ok: false,
      reason: `function ${JSON.stringify(declaration)} must look like "function name(type name, ...)"`,
    };
  }
  const parsed = parseDeclaration("function", declaration, text);
  if (!parsed.ok) return parsed;
  const spec: SpecFunction = {
    type: "function",
    name: parsed.item.name,
    inputs: parsed.item.inputs.map((p) => specParam(p, false)),
    outputs: [],
    stateMutability: "nonpayable",
  };
  return { ok: true, fn: { declaration, signature: parsed.signature, spec, params: parsed.params } };
}
