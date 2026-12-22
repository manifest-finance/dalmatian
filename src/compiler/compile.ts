// The rule compiler: every team's monitors for one chain → one engine snapshot.
//
// Pure: no I/O, no clock, no randomness. The same input gives a byte-identical snapshot.
//
// Isolation rule. One tenant's mistake must not hold back anyone else's rules, and the snapshot must never
// carry a monitor the engine could reject, because the engine's validate-before-swap rejects the whole
// snapshot for one bad file. So the compiler always returns a snapshot of every monitor that compiled, plus
// a structured error for everything it left out:
// - a monitor that fails any check is left out on its own (`monitor` set);
// - every member of a name or file-name collision group is left out (collisions are always within one team,
//   since names and file names carry the team slug), and nothing is renamed;
// - a team that fails a team-level check (slug, ID, duplicate slug) is left out entirely (`monitor: null`).
// Healthy monitors, in the same team or any other, are always compiled. At plan time the control plane
// rejects a plan whose team has any error (`errorsForTeam`, on the team alone), so excluded monitors normally
// never reach apply.
//
// Function declarations are the exception: they are shared across teams on one address (see below). The plan
// checks a newcomer against other teams' stored declarations (declarations.ts), so a team cannot evict another
// team's monitors; apply writes a per-address index of declarations in the same transaction as the monitors, so two
// concurrent applies cannot both be admitted. Should the compiler still meet a cross-team conflict (monitors stored
// before the index, or a set published with the local CLI), it keeps the declaration the live snapshot already holds
// (`liveFunctions`) and leaves out only the newcomer; with no live declaration to defer to, it leaves out every
// monitor involved, as before. Each error is reported under the
// team whose monitor was left out, and the compiler Lambda records them for that team's `status`.
// If the engine still rejects a published snapshot (a check the compiler does not replicate), that is
// reported back through the reload status contract in status.ts, not only logged.
//
// Translation per monitor:
// - each event and function declaration becomes a contract-spec ABI entry and the canonical signature the
//   engine matches; a monitor over several addresses repeats the spec for each;
// - the expression passes through unchanged, after the validation hook accepts it, to every event and function;
// - the transaction condition becomes the engine's one transaction entry (see engineStatus for what the
//   engine can and cannot tell about a transaction's status);
// - the name is prefixed with the team slug; names and file names must be unique, and are never renamed;
// - severity passes through as a label in the notify trigger's arguments, and reason, when set, after it;
// - channels are dropped (the alert router resolves them per team at delivery time);
// - disabled monitors are validated but left out of the snapshot;
// - eoa_approval becomes a trigger condition running the bundled eoa_approval.py filter, shipped in the snapshot
//   beside the notify script. frequency, rate_limit, supply_change, oracle_change and depeg run in the notify
//   script, which gets the check as its last argument and keeps the check's state under the state-key prefix.
//   Each check needs the monitor shape it reads (checkShapeError).

import { readFileSync } from "node:fs";

import { MAX_FUNCTIONS_PER_ADDRESS, type LiveFunctions } from "./declarations.js";
import { parseEvent, parseFunction, type ParsedEvent, type ParsedFunction, type SpecFunction } from "./event.js";
import { grammarValidator, transactionExpressionError, type ExpressionValidator } from "./expression.js";
import { compactJson, stableJson } from "./json.js";
import { selector } from "./selector.js";
import { engineName, fileBase, nameKey, slugify, stateKeyPrefix, TEAM_ID, TEAM_SLUG } from "./names.js";
import type {
  CompileError,
  CompileErrorCode,
  CompileResult,
  Monitor,
  Snapshot,
  SnapshotMonitor,
  TeamRules,
} from "./types.js";
import type { Check, TransactionStatus } from "../domain/types.js";

export const NOTIFY_SCRIPT_FILE = "lookout_notify.py";
export const EOA_APPROVAL_SCRIPT_FILE = "eoa_approval.py";
/** The checks the compiler turns into engine conditions; a monitor with any other check is left out. */
export const COMPILED_CHECKS: ReadonlySet<string> = new Set([
  "eoa_approval",
  "frequency",
  "rate_limit",
  "supply_change",
  "oracle_change",
  "depeg",
  "balance_below",
  "reserve_below",
]);
// The one event a check reads, for the checks that read one, and how the error names it. The eoa_approval filter
// reads `spender` and the amount by name; the notify script reads Transfer and AnswerUpdated by position.
const TRANSFER = {
  pattern: /^event Transfer\(address indexed \w+, address indexed \w+, uint256 \w+\)$/,
  example: "event Transfer(address indexed from, address indexed to, uint256 value)",
};
const CHECK_EVENTS: Record<string, { pattern: RegExp; example: string }> = {
  eoa_approval: {
    pattern: /^event Approval\(.*\bspender, uint256 (value|amount)\)$/,
    example: "event Approval(address indexed owner, address indexed spender, uint256 value)",
  },
  rate_limit: TRANSFER,
  supply_change: TRANSFER,
  balance_below: TRANSFER,
  reserve_below: TRANSFER,
  oracle_change: {
    pattern: /^event AnswerUpdated\(int256 indexed \w+, uint256 indexed \w+, uint256 \w+\)$/,
    example: "event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt)",
  },
};

/**
 * Whether a balance check's expression lets through every transfer in or out of the holder. One that leaves some out
 * (outflows only, or large ones only) would hide a refill, and with it the next time the balance falls.
 */
function matchesEveryMove(event: string, expression: unknown, holder: string): boolean {
  if (expression === null || expression === undefined) return true;
  const [from, to] = [...event.matchAll(/address indexed (\w+)/g)].map((p) => `${p[1]} == ${holder}`.toLowerCase());
  const sides = String(expression)
    .split(/\s+OR\s+/)
    .map((side) =>
      side
        .replace(/[()]/g, "")
        .replace(/\s*==\s*/, " == ")
        .trim()
        .toLowerCase(),
    );
  return sides.length === 2 && sides.includes(from) && sides.includes(to);
}

/** Why a monitor cannot carry its check, or null when it can (or has none, or one that reads no event). */
export function checkShapeError(m: {
  check?: { type: string; holder?: unknown };
  events?: unknown;
  functions?: unknown;
  addresses?: unknown;
  expression?: unknown;
  transaction?: { expression?: unknown };
}): string | null {
  const need = m.check ? CHECK_EVENTS[m.check.type] : undefined;
  if (!need) return null;
  const ok =
    Array.isArray(m.events) && m.events.length === 1 && need.pattern.test(m.events[0]) && m.functions === undefined;
  if (!ok) return `${m.check!.type} needs exactly the event "${need.example}" and no functions`;
  // These compare one token's balance, in that token's decimals, with one line.
  if ((m.check!.type === "balance_below" || m.check!.type === "reserve_below") && m.addresses !== undefined)
    return `${m.check!.type} watches one token: set address, not addresses`;
  if (m.check!.type === "balance_below" || m.check!.type === "reserve_below") {
    if (!matchesEveryMove((m.events as string[])[0], m.expression, String(m.check!.holder)))
      return `${m.check!.type} must see every transfer that moves the balance: set expression to null or to "from == <holder> OR to == <holder>", with the event's own parameter names`;
    if (typeof m.transaction?.expression === "string")
      return `${m.check!.type} must see every transfer that moves the balance: set transaction.expression to null`;
  }
  return null;
}
/** The check as the notify script gets it: reserve_below also carries the selector of the function it calls. */
function scriptArgument(check: Check): Record<string, unknown> {
  return check.type === "reserve_below" ? { ...check, reserve_selector: selector(check.reserve_function) } : check;
}
/** The engine kills a script after this. lookout_notify.py stops itself earlier (_RUN_SECONDS); raise or lower both. */
export const TRIGGER_TIMEOUT_MS = 15000;
export { MAX_FUNCTIONS_PER_ADDRESS };
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export interface CompileOptions {
  /** Every chain the deployment runs an engine for. A monitor on any other network is rejected. Default: [chain]. */
  configuredChains?: readonly string[];
  /** The version currently published for this chain (e.g. "v3"), or null for the first. The result is the next. */
  previousVersion?: string | null;
  /**
   * The reload directory as the engine resolves it from its working directory (its MONITOR_RELOAD_DIR). Trigger
   * script paths are written relative to it. Default "./rules".
   */
  scriptRoot?: string;
  /** Expression validation hook. Default: grammarValidator in expression.ts. */
  validateExpression?: ExpressionValidator;
  /** Notify script contents. Default: the bundled src/compiler/scripts/lookout_notify.py. */
  notifyScript?: string;
  /** eoa_approval filter contents. Default: the bundled src/compiler/scripts/eoa_approval.py. */
  eoaApprovalScript?: string;
  /**
   * Monitors the engine rejected in an earlier version (status.ts, caller side, step 2). Each is left out
   * with code "engine_rejected" and the engine's reason, matched by team slug and monitor name.
   */
  engineRejections?: readonly { team: string; monitor: string; reason: string }[];
  /**
   * The function declarations of the snapshot currently published for this chain (declarations.ts,
   * liveFunctions). On a cross-team conflict or an address over the function budget, the monitors whose
   * declarations are live there are kept and only the newcomers are left out. Default: none, so every monitor
   * involved is left out.
   */
  liveFunctions?: LiveFunctions;
}

let bundledScript: string | undefined;
export function bundledNotifyScript(): string {
  bundledScript ??= readFileSync(new URL(`./scripts/${NOTIFY_SCRIPT_FILE}`, import.meta.url), "utf8");
  return bundledScript;
}

let bundledEoaApproval: string | undefined;
export function bundledEoaApprovalScript(): string {
  bundledEoaApproval ??= readFileSync(new URL(`./scripts/${EOA_APPROVAL_SCRIPT_FILE}`, import.meta.url), "utf8");
  return bundledEoaApproval;
}

/** The snapshot version after `previous`: "v1" first, then "v2", "v3", … */
export function nextVersion(previous: string | null | undefined): string {
  if (previous === null || previous === undefined) return "v1";
  const m = /^v([1-9][0-9]*)$/.exec(previous);
  if (!m) throw new Error(`previous snapshot version ${JSON.stringify(previous)} is not of the form v<N>`);
  return `v${Number(m[1]) + 1}`;
}

interface Candidate {
  team: TeamRules;
  monitor: Monitor;
  index: number;
}

interface Compiled {
  candidate: Candidate;
  base: string;
  /** Lowercased and sorted. */
  addresses: string[];
  functions: ParsedFunction[];
  /** The monitor file, given the function spec entries each of its addresses must carry. */
  monitorJson: (functionSpecs: ReadonlyMap<string, SpecFunction[]>) => string;
  triggerJson: string;
  entry: SnapshotMonitor;
}

export function compile(teams: readonly TeamRules[], chain: string, options: CompileOptions = {}): CompileResult {
  const configured = options.configuredChains ?? [chain];
  if (!configured.includes(chain)) {
    throw new Error(`chain ${JSON.stringify(chain)} is not one of the configured chains (${configured.join(", ")})`);
  }
  const version = nextVersion(options.previousVersion);
  const scriptRoot = (options.scriptRoot ?? "./rules").replace(/\/+$/, "");
  const scriptPath = `${scriptRoot}/${version}/triggers/scripts/${NOTIFY_SCRIPT_FILE}`;
  const eoaApprovalPath = `${scriptRoot}/${version}/triggers/scripts/${EOA_APPROVAL_SCRIPT_FILE}`;
  const validate = options.validateExpression ?? grammarValidator;

  const errors: CompileError[] = [];
  const fail = (c: Candidate, code: CompileErrorCode, reason: string) =>
    errors.push({
      team: c.team.slug,
      monitor: typeof c.monitor?.name === "string" ? c.monitor.name : null,
      index: c.index,
      code,
      reason,
    });

  // Team-level checks. A team that fails one contributes no monitors.
  const slugCounts = new Map<string, number>();
  for (const t of teams) slugCounts.set(t.slug, (slugCounts.get(t.slug) ?? 0) + 1);
  const validTeams: TeamRules[] = [];
  for (const team of teams) {
    const reason = !Array.isArray(team.monitors)
      ? "team monitors must be a list"
      : typeof team.slug !== "string" || !TEAM_SLUG.test(team.slug)
        ? `team slug ${JSON.stringify(team.slug)} must be lowercase letters, digits and single hyphens`
        : typeof team.id !== "string" || !TEAM_ID.test(team.id)
          ? `team ID ${JSON.stringify(team.id)} must be letters, digits, '_' and '-'`
          : slugCounts.get(team.slug)! > 1
            ? `team slug ${JSON.stringify(team.slug)} appears more than once in the input`
            : null;
    if (reason) errors.push({ team: team.slug, monitor: null, index: null, code: "invalid_team", reason });
    else validTeams.push(team);
  }

  // Monitors for this chain. Monitors on another configured chain belong to that chain's snapshot.
  const candidates: Candidate[] = [];
  for (const team of validTeams) {
    team.monitors.forEach((monitor, index) => {
      const c = { team, monitor, index };
      const shape = shapeError(monitor);
      if (shape) {
        fail(c, "invalid_monitor", shape);
      } else if (rejectedBy(options.engineRejections, team.slug, monitor.name) !== null) {
        fail(
          c,
          "engine_rejected",
          `the engine rejected this monitor: ${rejectedBy(options.engineRejections, team.slug, monitor.name)}`,
        );
      } else if (!configured.includes(monitor.network)) {
        fail(c, "unsupported_network", `network ${JSON.stringify(monitor.network)} has no engine configured`);
      } else if (monitor.network === chain) {
        candidates.push(c);
      }
    });
  }

  // Name and file-name uniqueness, per team (the slug prefix separates teams). Both groupings are computed over
  // every named monitor before anything is excluded, and every member of a colliding group is rejected, so the
  // result depends neither on input order nor on which collision is found first: when "A-B" and "a-b" clash by
  // name, "A B", which shares their file name, is still rejected rather than surviving their exclusion.
  const collided = new Set<Candidate>();
  for (const team of validTeams) {
    const mine = candidates.filter((c) => c.team === team);
    const named: Candidate[] = [];
    for (const c of mine) {
      if (slugify(c.monitor.name)) {
        named.push(c);
      } else {
        fail(c, "invalid_name", "monitor name must contain at least one ASCII letter or digit");
        collided.add(c);
      }
    }
    const byName = groupBy(named, (c) => nameKey(c.monitor.name));
    const byFile = groupBy(named, (c) => fileBase(team.slug, c.monitor.name));
    for (const group of byName.values()) {
      if (group.length > 1) {
        for (const c of group) {
          const others = group.filter((o) => o !== c).map(describe);
          fail(
            c,
            "name_collision",
            `monitor names must be unique ignoring case and surrounding spaces; clashes with ${others.join(", ")}`,
          );
          collided.add(c);
        }
      }
    }
    for (const [base, group] of byFile) {
      for (const c of group) {
        // Same-name members are already reported as a name collision; name only the ones that differ.
        const others = group.filter((o) => nameKey(o.monitor.name) !== nameKey(c.monitor.name)).map(describe);
        if (others.length) {
          fail(
            c,
            "filename_collision",
            `monitor name maps to the same file name (${base}) as ${others.join(", ")}; rename one of them`,
          );
          collided.add(c);
        }
      }
    }
  }

  let compiled: Compiled[] = [];
  for (const c of candidates) {
    const out = compileMonitor(c, { chain, scriptPath, eoaApprovalPath, validate, fail });
    if (out && !collided.has(c) && c.monitor.enabled !== false) compiled.push(out);
  }

  // The engine decodes a call with the first contract spec it holds for the transaction's address, across
  // every monitor of every team, not
  // with the matching monitor's own. So every monitor on an address carries the same function entries: the
  // union of what all of them declare there. One entry per signature is all the engine can hold, and it names
  // the arguments an expression refers to, so monitors that declare one signature on one address with
  // different parameter names are left out: all of them, unless one declaration is already live there, which
  // is kept (incumbents win; see the header).
  // The union is repeated in every monitor on the address, so it is bounded as well: over the budget, monitors
  // whose functions there are all live are kept, and the ones that add a function that is not live are left out.
  const live = options.liveFunctions ?? new Map<string, ReadonlyMap<string, string>>();
  const rows = compiled.flatMap((m) => m.addresses.flatMap((address) => m.functions.map((fn) => ({ m, address, fn }))));
  const leftOut = new Set<Compiled>();
  const leaveOut = (m: Compiled, reason: string) => {
    if (!leftOut.has(m)) fail(m.candidate, "invalid_function", reason);
    leftOut.add(m);
  };
  for (const group of groupBy(rows, (r) => `${r.address} ${r.fn.signature}`).values()) {
    if (new Set(group.map((r) => r.fn.params.join())).size < 2) continue;
    const { address, fn } = group[0];
    const incumbent = live.get(address)?.get(fn.signature);
    const kept = group.some((r) => r.fn.params.join() === incumbent) ? incumbent : undefined;
    for (const r of group) {
      if (r.fn.params.join() === kept) continue;
      leaveOut(
        r.m,
        kept === undefined
          ? `function ${fn.signature} on ${address} is declared with different parameter names by another monitor; the engine keeps one declaration per address, so they must agree`
          : `function ${fn.signature} on ${address} is already live with different parameter names, declared by another monitor; the engine keeps one declaration per address, so this monitor is left out until it uses the same names`,
      );
    }
  }
  for (const [address, group] of groupBy(rows, (r) => r.address)) {
    const kept = group.filter((r) => !leftOut.has(r.m));
    if (new Set(kept.map((r) => r.fn.signature)).size <= MAX_FUNCTIONS_PER_ADDRESS) continue;
    const liveHere = live.get(address);
    const newcomers = new Set(kept.filter((r) => !liveHere?.has(r.fn.signature)).map((r) => r.m));
    for (const { m } of kept) {
      if (liveHere?.size && !newcomers.has(m)) continue;
      leaveOut(
        m,
        liveHere?.size
          ? `more than ${MAX_FUNCTIONS_PER_ADDRESS} functions are declared on ${address} across its monitors; this monitor adds functions that are not live there yet, so it is left out`
          : `more than ${MAX_FUNCTIONS_PER_ADDRESS} functions are declared on ${address} across its monitors`,
      );
    }
  }
  compiled = compiled.filter((m) => !leftOut.has(m));
  const functionSpecs = new Map<string, SpecFunction[]>();
  for (const [address, group] of groupBy(rows, (r) => r.address)) {
    const specs = new Map(group.filter((r) => !leftOut.has(r.m)).map((r) => [r.fn.signature, r.fn.spec]));
    functionSpecs.set(
      address,
      [...specs].sort(([x], [y]) => cmp(x, y)).map(([, spec]) => spec),
    );
  }

  errors.sort(
    (a, b) =>
      cmp(String(a.team), String(b.team)) ||
      (a.index ?? -1) - (b.index ?? -1) ||
      cmp(a.code, b.code) ||
      cmp(a.reason, b.reason),
  );

  const files: Record<string, string> = {};
  const sorted = [...compiled].sort((a, b) => cmp(a.base, b.base));
  for (const m of sorted) {
    files[`monitors/${m.base}.json`] = m.monitorJson(functionSpecs);
    files[`triggers/${m.base}_notify.json`] = m.triggerJson;
  }
  files[`triggers/scripts/${NOTIFY_SCRIPT_FILE}`] = options.notifyScript ?? bundledNotifyScript();
  if (sorted.some((m) => m.candidate.monitor.check?.type === "eoa_approval"))
    files[`triggers/scripts/${EOA_APPROVAL_SCRIPT_FILE}`] = options.eoaApprovalScript ?? bundledEoaApprovalScript();
  const snapshot: Snapshot = {
    version,
    previousVersion: options.previousVersion ?? null,
    chain,
    files: sortRecord(files),
    monitors: sorted.map((m) => m.entry),
  };
  return { snapshot, errors };
}

function rejectedBy(rejections: CompileOptions["engineRejections"], team: string, monitor: string): string | null {
  const hit = (rejections ?? []).find((r) => r.team === team && nameKey(r.monitor) === nameKey(monitor));
  return hit ? hit.reason : null;
}

/** The errors that block a team's plan: its own monitors' and its team-level errors. */
export function errorsForTeam(result: CompileResult, slug: string): CompileError[] {
  return result.errors.filter((e) => e.team === slug);
}

const SEVERITIES = new Set(["INFO", "HIGH", "CRITICAL"]);

/** Runtime shape check for callers that did not validate against the contract (the CLI, tests, bad data). */
function shapeError(m: unknown): string | null {
  if (m === null || typeof m !== "object" || Array.isArray(m)) return "monitor must be an object";
  const r = m as Record<string, unknown>;
  for (const key of ["name", "network"]) {
    if (typeof r[key] !== "string") return `${key} must be a string`;
  }
  if ((r.address === undefined) === (r.addresses === undefined)) return "set exactly one of address and addresses";
  if (r.address !== undefined && typeof r.address !== "string") return "address must be a string";
  if (r.addresses !== undefined && !(Array.isArray(r.addresses) && r.addresses.every((a) => typeof a === "string"))) {
    return "addresses must be a list of strings";
  }
  for (const key of ["events", "functions"]) {
    if (r[key] !== undefined && !(Array.isArray(r[key]) && r[key].every((e) => typeof e === "string"))) {
      return `${key} must be a list of strings`;
    }
  }
  if (r.transaction !== undefined) {
    const t = r.transaction as Record<string, unknown> | null;
    if (t === null || typeof t !== "object" || Array.isArray(t)) return "transaction must be an object";
    if (t.status !== undefined && !["any", "success", "failure"].includes(t.status as string)) {
      return "transaction.status must be any, success or failure";
    }
    if (t.expression !== undefined && t.expression !== null && typeof t.expression !== "string") {
      return "transaction.expression must be a string or null";
    }
  }
  if (r.events === undefined && r.functions === undefined && r.transaction === undefined) {
    return "set at least one of events, functions and transaction";
  }
  if (r.expression !== undefined && r.expression !== null && typeof r.expression !== "string") {
    return "expression must be a string or null";
  }
  if (typeof r.severity !== "string" || !SEVERITIES.has(r.severity)) return "severity must be INFO, HIGH or CRITICAL";
  if (r.enabled !== undefined && typeof r.enabled !== "boolean") return "enabled must be a boolean";
  // It becomes a trigger argument, which the engine reads only as a string.
  if (r.reason !== undefined && typeof r.reason !== "string") return "reason must be a string";
  if (r.check !== undefined && (r.check === null || typeof r.check !== "object" || Array.isArray(r.check))) {
    return "check must be an object";
  }
  return null;
}

function compileMonitor(
  c: Candidate,
  ctx: {
    chain: string;
    scriptPath: string;
    eoaApprovalPath: string;
    validate: ExpressionValidator;
    fail: (c: Candidate, code: CompileErrorCode, reason: string) => void;
  },
): Compiled | null {
  const { team, monitor } = c;
  let ok = true;

  const eoaApproval = monitor.check?.type === "eoa_approval";
  // The checks the notify script runs; it gets the check as its last argument.
  const scriptCheck = monitor.check !== undefined && !eoaApproval ? monitor.check : undefined;
  if (monitor.check !== undefined && !COMPILED_CHECKS.has(monitor.check.type)) {
    ctx.fail(
      c,
      "unsupported_check",
      `check ${JSON.stringify(monitor.check.type)} is not supported by the compiler yet`,
    );
    ok = false;
  }
  const shape =
    monitor.check !== undefined && COMPILED_CHECKS.has(monitor.check.type) ? checkShapeError(monitor) : null;
  if (shape) {
    ctx.fail(c, "unsupported_check", shape);
    ok = false;
  }
  const addresses = monitor.addresses ?? [monitor.address!];
  if (!addresses.length) {
    // The engine accepts a monitor with no addresses and never matches it.
    ctx.fail(c, "invalid_address", "addresses must not be empty");
    ok = false;
  }
  for (const address of addresses) {
    if (!ADDRESS.test(address)) {
      ctx.fail(c, "invalid_address", `address ${JSON.stringify(address)} must be 0x followed by 40 hex digits`);
      ok = false;
    }
  }
  if (new Set(addresses.map((a) => a.toLowerCase())).size !== addresses.length) {
    ctx.fail(c, "invalid_address", "addresses contains the same address twice");
    ok = false;
  }

  const events: ParsedEvent[] = [];
  if (monitor.events !== undefined && !monitor.events.length) {
    ctx.fail(c, "invalid_event", "monitor must declare at least one event");
    ok = false;
  }
  for (const declaration of monitor.events ?? []) {
    const parsed = parseEvent(declaration);
    if (!parsed.ok) {
      ctx.fail(c, "invalid_event", parsed.reason);
      ok = false;
    } else if (events.some((e) => e.signature === parsed.event.signature)) {
      ctx.fail(c, "invalid_event", `event ${parsed.event.signature} is declared twice`);
      ok = false;
    } else {
      events.push(parsed.event);
    }
  }

  const functions: ParsedFunction[] = [];
  if (monitor.functions !== undefined && !monitor.functions.length) {
    ctx.fail(c, "invalid_function", "functions must not be empty; leave it out instead");
    ok = false;
  }
  for (const declaration of monitor.functions ?? []) {
    const parsed = parseFunction(declaration);
    if (!parsed.ok) {
      ctx.fail(c, "invalid_function", parsed.reason);
      ok = false;
    } else if (functions.some((f) => f.signature === parsed.fn.signature)) {
      ctx.fail(c, "invalid_function", `function ${parsed.fn.signature} is declared twice`);
      ok = false;
    } else {
      functions.push(parsed.fn);
    }
  }

  // A caller that omits the key gets the contract's default rather than a missing field in the engine file.
  const expression = monitor.expression ?? null;
  if (ok && expression !== null) {
    if (!events.length && !functions.length) {
      ctx.fail(c, "invalid_expression", "expression needs events or functions; use transaction.expression instead");
      ok = false;
    } else {
      const reason = ctx.validate(expression, { events, ...(functions.length ? { functions } : {}), chain: ctx.chain });
      if (reason !== null) {
        ctx.fail(c, "invalid_expression", reason);
        ok = false;
      }
    }
  }

  // By what the monitor declares, not what parsed: a broken declaration must not add or hide a status error.
  const status = engineStatus(
    monitor.transaction?.status ?? "any",
    (monitor.events ?? []).length > 0,
    (monitor.functions ?? []).length > 0,
  );
  if (status === null) {
    ctx.fail(
      c,
      "unsupported_transaction",
      `transaction.status ${JSON.stringify(monitor.transaction?.status)} is not supported for this monitor yet: telling a reverted transaction from a successful one would make the engine fetch a receipt for every transaction without logs in every block; use "any"`,
    );
    ok = false;
  }
  const transactionExpression = monitor.transaction?.expression ?? null;
  if (transactionExpression !== null) {
    const reason = transactionExpressionError(transactionExpression);
    if (reason !== null) {
      ctx.fail(c, "invalid_transaction", reason);
      ok = false;
    }
  }
  if (!ok) return null;

  const base = fileBase(team.slug, monitor.name);
  const name = engineName(team.slug, monitor.name);
  const trigger = `${base}_notify`;

  const watched = addresses.map((a) => a.toLowerCase()).sort();
  const monitorJson = (functionSpecs: ReadonlyMap<string, SpecFunction[]>) =>
    stableJson({
      name,
      paused: false,
      networks: [monitor.network],
      addresses: watched.map((address) => ({
        address,
        contract_spec: [...events.map((e) => e.spec), ...(functionSpecs.get(address) ?? [])],
      })),
      match_conditions: {
        events: events.map((e) => ({ signature: e.signature, expression })),
        functions: functions.map((f) => ({ signature: f.signature, expression })),
        transactions: [{ status, expression: transactionExpression }],
      },
      trigger_conditions: eoaApproval
        ? [{ arguments: [], language: "Python", script_path: ctx.eoaApprovalPath, timeout_ms: TRIGGER_TIMEOUT_MS }]
        : [],
      triggers: [trigger],
    });

  const triggerJson = stableJson({
    [trigger]: {
      name: `${name} Notify`,
      trigger_type: "script",
      config: {
        language: "Python",
        script_path: ctx.scriptPath,
        // [team ID, team slug, monitor name as written, severity label, state-key prefix, reason if set, check]
        // The reason is "" when a check follows it and the monitor has none.
        arguments: [
          team.id,
          team.slug,
          monitor.name,
          monitor.severity,
          stateKeyPrefix(team.id, ctx.chain, monitor.name),
          ...(monitor.reason || scriptCheck ? [monitor.reason ?? ""] : []),
          ...(scriptCheck ? [compactJson(scriptArgument(scriptCheck))] : []),
        ],
        timeout_ms: TRIGGER_TIMEOUT_MS,
      },
    },
  });

  const entry: SnapshotMonitor = {
    team: team.slug,
    teamId: team.id,
    monitor: monitor.name,
    index: c.index,
    engineName: name,
    file: `monitors/${base}.json`,
  };
  return { candidate: c, base, addresses: watched, functions, monitorJson, triggerJson, entry };
}

/**
 * The engine's transaction status for a monitor, or null when the compiler refuses the one asked for.
 *
 * Since upstream 1.7.0 of OpenZeppelin Monitor, the engine fetches a
 * receipt for each transaction in the block that emitted no logs of its own whenever a transaction condition's
 * status is not "Any". It does so per monitor, before checking
 * whether the transaction touches a watched address, and without caching across monitors: on mainnet that is
 * about a third of all transactions. A transaction with
 * logs is taken as successful, which is true, since a reverted one emits none.
 * (Before 1.7.0 the engine looked at the logs of the whole block, so "Success" cost almost nothing.)
 *
 * So the compiler emits "Any" for every monitor it accepts:
 * - events only: an event match needs a log in the transaction, so the transaction did not revert; "Any"
 *   matches exactly what "Success" would, for both "any" and "success", and fetches no receipts.
 *   "failure" could never match an event and is refused.
 * - anything matched by a function or by the transaction alone: "Any", which matches reverted transactions
 *   too. "success" and "failure" are refused there: honouring them would bring back a receipt fetch for every
 *   log-less transaction in every block, until the engine fetches receipts only for transactions that touch a
 *   watched address (OpenZeppelin Monitor issue 540).
 * gas_used in a transaction expression would fetch a receipt for every transaction; expression.ts refuses it.
 */
function engineStatus(status: TransactionStatus, hasEvents: boolean, hasFunctions: boolean): "Any" | null {
  if (hasEvents && !hasFunctions) return status === "failure" ? null : "Any";
  return status === "any" ? "Any" : null;
}

function describe(c: Candidate): string {
  return `monitor ${c.index + 1} (${JSON.stringify(c.monitor.name)})`;
}

function groupBy<T>(items: T[], key: (t: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    out.set(k, [...(out.get(k) ?? []), item]);
  }
  return out;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortRecord(r: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(r).sort(([a], [b]) => cmp(a, b)));
}
