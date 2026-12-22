// Ported from lookout-skills mock/monitors.ts: normalise, listKey, validate and
// diff are the mock's code, kept line for line where possible so the two stay
// comparable. The additions are marked "Tightened": limits and rules that the
// contract's bare-object request schema leaves open, plus a final check of every
// monitor against the contract's Monitor schema.
import { checkShapeError } from "../compiler/compile.js";
import { RESERVE_FUNCTION } from "../compiler/selector.js";
import { matchesComponent } from "../contract/openapi.js";
import type { Monitor } from "./types.js";

export interface FieldError {
  monitor: string;
  field: string;
  message: string;
}
export interface Change {
  action: "create" | "update" | "delete";
  name: string;
  fields?: string[];
}

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
/** Tightened: nesting past this depth is no monitor; a valid one nests about four deep. */
export const MAX_MONITOR_DEPTH = 16;
/** Thrown by listKey for input nested deeper than any valid monitor, which no plan can have been issued for. */
export class UnplannableList extends Error {}
// Tightened: the recursion is bounded, so unvalidated input from the apply body cannot exhaust the stack.
const sortedKeys = (v: unknown, depth = 0): unknown => {
  if (depth > MAX_MONITOR_DEPTH) throw new UnplannableList(`nested deeper than ${MAX_MONITOR_DEPTH}`);
  return Array.isArray(v)
    ? v.map((x) => sortedKeys(x, depth + 1))
    : isObj(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, sortedKeys(v[k], depth + 1)]),
        )
      : v;
};
const canon = (v: unknown) => JSON.stringify(sortedKeys(v));
// Tightened: only a list of strings is sorted. Sorting coerces elements to strings, which
// throws for an object such as {"toString": 1}; validate() then rejects the unsorted list.
const sortSet = (v: unknown) => (Array.isArray(v) && v.every((x) => typeof x === "string") ? [...v].sort() : v);
const lowerSet = (v: unknown) =>
  Array.isArray(v) && v.every((x) => typeof x === "string") ? v.map((x) => x.toLowerCase()).sort() : v;

// The one normal form used for diffing, storing and plan matching. Unknown keys survive so validation can reject them.
export function normalise(m: unknown): any {
  if (!isObj(m)) return m;
  return {
    ...m,
    ...(typeof m.address === "string" ? { address: m.address.toLowerCase() } : {}),
    ...(m.addresses === undefined ? {} : { addresses: lowerSet(m.addresses) }),
    ...(m.events === undefined ? {} : { events: sortSet(m.events) }),
    ...(m.functions === undefined ? {} : { functions: sortSet(m.functions) }),
    ...(isObj(m.transaction)
      ? {
          transaction: {
            ...m.transaction,
            status: m.transaction.status ?? "any",
            expression: m.transaction.expression ?? null,
          },
        }
      : {}),
    channels: sortSet(m.channels),
    expression: m.expression === undefined ? null : m.expression,
    enabled: m.enabled === undefined ? true : m.enabled,
  };
}

// Order-independent key of the normalised list. Throws UnplannableList for input nested past MAX_MONITOR_DEPTH.
export function listKey(list: unknown[]): string {
  const norm = list.map((m) => canon(normalise(m)));
  return JSON.stringify(norm.sort());
}

/** Tightened: limits on sizes the contract leaves unbounded. */
export const LIMITS = {
  nameLength: 128,
  events: 32,
  eventLength: 512,
  /** As the contract's Monitor.addresses: 2 to 20, with `address` for one. */
  addresses: 20,
  /** Addresses times declarations: the compiler writes every declaration's ABI entry once per address. */
  addressDeclarations: 256,
  expressionLength: 2048,
  channels: 16,
  decimals: 255,
  /** A rate_limit amount: up to 78 digits covers any uint256 in base units. */
  amountLength: 78,
  /** A check's window_seconds: 7 days keeps the window's state file small. */
  checkWindowSeconds: 7 * 86400,
} as const;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const isAddress = (v: unknown) => typeof v === "string" && ADDRESS.test(v);

const KNOWN = [
  "name",
  "network",
  "address",
  "addresses",
  "events",
  "functions",
  "transaction",
  "expression",
  "check",
  "severity",
  "channels",
  "enabled",
  "reason",
];
const REQUIRED = ["name", "network", "severity", "channels"];
const STATUSES = ["any", "success", "failure"];
// Control characters, and the Unicode line breaks (NEL, line and paragraph separators) that would start a second line.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/;
const FRAGMENT = { events: /^event \w+\(.*\)$/, functions: /^function \w+\(.*\)$/ };
export const SEVERITIES = ["INFO", "HIGH", "CRITICAL"] as const;
// Tightened: decimals are capped, and numbers must be finite.
const int =
  (min: number, max = Number.MAX_SAFE_INTEGER) =>
  (v: unknown) =>
    Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;
const finite = (x: unknown) => typeof x === "number" && Number.isFinite(x);
const pair = (t: (x: unknown) => boolean) => (v: unknown) => Array.isArray(v) && v.length === 2 && v.every(t);
// Tightened: a band is [low, high] with low <= high.
const band = (v: unknown) => pair(finite)(v) && (v as number[])[0] <= (v as number[])[1];
const decimals = int(0, LIMITS.decimals);
// Tightened: the amount's length is capped.
const amount = (v: unknown) =>
  typeof v === "string" && v.length <= LIMITS.amountLength && /^[0-9]+(\.[0-9]+)?$/.test(v);
const CHECKS: Record<string, Record<string, (v: unknown) => boolean>> = {
  frequency: { window_seconds: int(1, LIMITS.checkWindowSeconds), threshold: int(1) },
  rate_limit: {
    direction: (v) => v === "mint" || v === "burn",
    limit: amount,
    decimals,
    window_seconds: int(1, LIMITS.checkWindowSeconds),
  },
  supply_change: { percent: num, window_seconds: int(1, LIMITS.checkWindowSeconds), decimals },
  oracle_change: { percent: num, window_seconds: int(1, LIMITS.checkWindowSeconds), decimals },
  depeg: {
    // Tightened: the pool and feeds are addresses, as the schema's descriptions say.
    pool: isAddress,
    token0_decimals: decimals,
    token1_decimals: decimals,
    warn_band: band,
    critical_band: band,
    feeds: pair(isAddress),
  },
  balance_below: { holder: isAddress, decimals, min: amount },
  reserve_below: {
    holder: isAddress,
    decimals,
    reserve: isAddress,
    reserve_function: (v) => typeof v === "string" && v.length <= 128 && RESERVE_FUNCTION.test(v),
    reserve_decimals: decimals,
    ratio: num,
  },
  eoa_approval: {},
};

/** The control plane's rule for a check: a known type, every parameter valid, and no unknown keys. */
export function checkError(c: unknown): string | null {
  if (!isObj(c)) return "check must be an object";
  const spec = typeof c.type === "string" && Object.hasOwn(CHECKS, c.type) ? CHECKS[c.type] : null;
  if (!spec) return `check.type must be one of ${Object.keys(CHECKS).join(", ")}`;
  const unknown = Object.keys(c).filter((k) => k !== "type" && !Object.hasOwn(spec, k));
  if (unknown.length) return `unknown check key ${unknown.join(", ")}`;
  const bad = Object.keys(spec).filter((k) => !spec[k](c[k]));
  return bad.length ? `invalid or missing check parameter ${bad.join(", ")}` : null;
}

// Validates already-normalised monitors. A network outside `networks` is reported separately.
export function validate(
  list: any[],
  channels: string[],
  networks: string[],
): { errors: FieldError[]; badNetwork: string | null } {
  const errors: FieldError[] = [];
  let badNetwork: string | null = null;
  const seenNames = new Set<string>();
  list.forEach((m, i) => {
    const id = isObj(m) && typeof m.name === "string" && m.name ? m.name : `#${i}`;
    const before = errors.length;
    const err = (field: string, message: string) => errors.push({ monitor: id, field, message });
    if (!isObj(m)) return err("", "monitor must be an object");
    for (const k of Object.keys(m)) if (!KNOWN.includes(k)) err(k, `unknown key ${k}`);
    for (const k of REQUIRED) if (m[k] === undefined) err(k, `${k} is required`);
    if (m.name !== undefined) {
      if (typeof m.name !== "string" || !m.name) err("name", "name must be a non-empty string");
      else if (seenNames.has(m.name)) err("name", `duplicate monitor name ${m.name}`);
      else seenNames.add(m.name);
      // Tightened: names are bounded and printable, since they label alerts and CLI output.
      if (typeof m.name === "string" && m.name.length > LIMITS.nameLength) {
        err("name", `name must be at most ${LIMITS.nameLength} characters`);
      }
      // eslint-disable-next-line no-control-regex
      if (typeof m.name === "string" && /[\u0000-\u001f\u007f]/.test(m.name)) {
        err("name", "name must not contain control characters");
      }
      if (typeof m.name === "string" && m.name !== m.name.trim()) {
        err("name", "name must not start or end with whitespace");
      }
    }
    if (m.network !== undefined) {
      if (typeof m.network !== "string") err("network", "network must be a string");
      else if (!networks.includes(m.network)) badNetwork ??= m.network;
    }
    if ((m.address === undefined) === (m.addresses === undefined)) {
      err("address", "set exactly one of address and addresses");
    }
    if (m.address !== undefined && !isAddress(m.address)) {
      err("address", "address must be 0x followed by 40 hex characters");
    }
    if (m.addresses !== undefined) {
      const a = m.addresses;
      if (!Array.isArray(a) || !a.every(isAddress)) {
        err("addresses", "addresses must be a list of 0x addresses with 40 hex characters");
      } else if (a.length < 2 || a.length > LIMITS.addresses) {
        err("addresses", `addresses takes 2 to ${LIMITS.addresses} entries; use address for one`);
      } else if (new Set(a).size !== a.length) err("addresses", "addresses contains a duplicate entry");
    }
    // Tightened: without this, one team inside every other limit compiles to tens of megabytes of snapshot.
    const declarations = [m.events, m.functions].reduce((n, l) => n + (Array.isArray(l) ? l.length : 0), 0);
    if (Array.isArray(m.addresses) && m.addresses.length * declarations > LIMITS.addressDeclarations) {
      err(
        "addresses",
        `addresses times events and functions must be at most ${LIMITS.addressDeclarations}; split the monitor`,
      );
    }
    if (m.events === undefined && m.functions === undefined && m.transaction === undefined) {
      err("events", "set at least one of events, functions and transaction");
    }
    for (const k of ["events", "functions", "channels"] as const) {
      if (m[k] === undefined) continue;
      if (!Array.isArray(m[k]) || m[k].some((x: unknown) => typeof x !== "string"))
        err(k, `${k} must be an array of strings`);
      else if (new Set(m[k]).size !== m[k].length) err(k, `${k} contains a duplicate entry`);
    }
    for (const k of ["events", "functions"] as const) {
      if (!Array.isArray(m[k]) || m[k].some((x: unknown) => typeof x !== "string")) continue;
      const word = k === "events" ? "event" : "function";
      if (!m[k].length) err(k, `${k} must not be empty; leave it out instead`);
      // Tightened: bounded count and length, shared by events and functions.
      if (m[k].length > LIMITS.events) err(k, `at most ${LIMITS.events} ${k} per monitor`);
      for (const e of m[k]) {
        if (e.length > LIMITS.eventLength)
          err(k, `${word} signatures must be at most ${LIMITS.eventLength} characters`);
        else if (!FRAGMENT[k].test(e))
          err(k, `${word} signature ${JSON.stringify(e)} must look like "${word} name(type arg)"`);
      }
    }
    if (m.transaction !== undefined) {
      const t = m.transaction;
      if (!isObj(t)) err("transaction", "transaction must be an object with status and expression");
      else {
        const unknown = Object.keys(t).filter((k) => k !== "status" && k !== "expression");
        if (unknown.length) err("transaction", `unknown transaction key ${unknown.join(", ")}`);
        if (!STATUSES.includes(t.status))
          err("transaction", `transaction.status must be one of ${STATUSES.join(", ")}`);
        if (t.expression !== null && typeof t.expression !== "string")
          err("transaction", "transaction.expression must be a string or null");
        // Tightened: bounded and non-blank, as the monitor's own expression.
        else if (typeof t.expression === "string" && !t.expression.trim())
          err("transaction", "transaction.expression must not be empty; use null for no condition");
        else if (typeof t.expression === "string" && t.expression.length > LIMITS.expressionLength)
          err("transaction", `transaction.expression must be at most ${LIMITS.expressionLength} characters`);
        if (t.status === "failure" && m.events !== undefined)
          err(
            "transaction",
            "a failed transaction emits no events, so this monitor could never fire; use functions or drop events",
          );
      }
    }
    if (m.expression !== null && typeof m.expression !== "string")
      err("expression", "expression must be a string or null");
    // Tightened: bounded and non-blank; an empty expression would read as "match nothing" to some engines.
    if (typeof m.expression === "string") {
      if (!m.expression.trim()) err("expression", "expression must not be empty; use null to match every event");
      else if (m.expression.length > LIMITS.expressionLength)
        err("expression", `expression must be at most ${LIMITS.expressionLength} characters`);
    }
    if (typeof m.enabled !== "boolean") err("enabled", "enabled must be a boolean");
    if (m.severity !== undefined && !SEVERITIES.includes(m.severity))
      err("severity", `severity must be one of ${SEVERITIES.join(", ")}`);
    const reason = m.reason;
    if (
      reason !== undefined &&
      !(typeof reason === "string" && reason.trim() && reason.length <= 300 && !CONTROL.test(reason))
    ) {
      err("reason", "reason must be one line of text, 1 to 300 characters");
    }
    if (Array.isArray(m.channels)) {
      for (const c of m.channels)
        if (typeof c === "string" && !channels.includes(c)) err("channels", `unknown channel ${c}`);
      // Tightened.
      if (m.channels.length > LIMITS.channels) err("channels", `at most ${LIMITS.channels} channels per monitor`);
    }
    if (m.check !== undefined) {
      const e = checkError(m.check);
      if (e) err("check", e);
      else {
        const shape = checkShapeError(m);
        if (shape) err("check", shape);
      }
    }
    // Tightened: a monitor that passed every rule above must also match the contract's
    // Monitor schema, so a gap in these rules cannot store something the API would
    // later refuse to return.
    if (errors.length === before) {
      const { ok, errors: text } = matchesComponent("Monitor", m);
      if (!ok) err("", `monitor does not match the contract: ${text}`);
    }
  });
  return { errors, badNetwork };
}

export function diff(current: Monitor[], next: Monitor[]): { changes: Change[]; unchanged: number; touched: string[] } {
  const cur = new Map(current.map((m) => [m.name, normalise(m)]));
  const changes: Change[] = [];
  let unchanged = 0;
  for (const m of next) {
    const old = cur.get(m.name);
    if (!old) {
      changes.push({ action: "create", name: m.name });
      continue;
    }
    const keys = new Set([...Object.keys(old), ...Object.keys(m)]);
    const fields = [...keys].filter((k) => canon((old as any)[k]) !== canon((m as any)[k]));
    if (fields.length) changes.push({ action: "update", name: m.name, fields });
    else unchanged++;
  }
  const kept = new Set(next.map((m) => m.name));
  const touched = changes.map((c) => c.name);
  for (const name of cur.keys()) if (!kept.has(name)) changes.push({ action: "delete", name });
  return { changes, unchanged, touched };
}
