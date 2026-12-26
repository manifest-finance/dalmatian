// Engine rejection feedback: turns the engine's report that it refused a rules version into the monitors the
// compiler leaves out of the next one.
//
// The engine validates a snapshot again before it swaps it in, and a check the compiler does not replicate (a
// uint160 comparison, say) makes it refuse the whole version for every team. It keeps running the previous
// rules and retries the same version every minute, so one bad monitor freezes every team's changes. Its status
// file (status-file.ts, relayed into the teams table by the status relay) carries the refusal as
// rules.failing: the version and one error string, the engine's per-monitor errors joined with "; ".
//
// Attribution reads only the start of that string. Every per-monitor error the engine writes begins
// "monitor '<engine name>' ", and an engine name begins with the
// owning team's slug, which the control plane assigns. Everything after that is tenant-controlled text: monitor
// names and expressions are interpolated unescaped, so a later "; monitor 'other: x' ..." fragment can be forged
// by any team. So exactly the first error is attributed, by matching the engine names of the rejected version's
// published monitor files, redacted as the engine redacts them, against the start of the string; a forger can only
// place their own team's names there. An error that does not start that way (a directory-level load error) is never attributed: the engine
// keeps its active rules, the compiler logs ATTRIBUTION_FAILED, which raises an operations alarm, and nothing is
// left out. One monitor (or, for a name that is a prefix of another, a few of one team's monitors) is excluded
// per rejected version, so N bad monitors take N engine rounds, each about a minute.
//
// Guardrails:
// - Fresh evidence only. The status must be fresh (written_at within the API's stale threshold), the failing
//   version must be the one CURRENT names now, and the engine must not already run it. Anything else is evidence
//   about a version that is no longer the newest, and is ignored.
// - Exactly the rejected definition. The monitor is excluded only if compiling the store's current definition
//   gives the same monitor file the rejected version published. A team that changed it since gets its change
//   evaluated by the engine instead of being charged with the old one.
// - No flapping. A rejection is remembered (RejectionStore) under the team, the monitor name, a fingerprint of the
//   stored definition and the engine version, never under the engine's text, so a rejection whose wording changes
//   keeps the monitor out rather than letting it back in. It is dropped, and the monitor tried again, only when the
//   team changes or removes the monitor, or the engine is upgraded (the fix may have been the engine's).
// - Bounded. At most MAX_REJECTIONS are remembered per network; past that nothing more is excluded and the
//   compiler logs ATTRIBUTION_FAILED.
//
// What the team sees: the compiler records the exclusion as an engine_rejected compile error, so GET status shows
// the monitor not_running with a reason from an allowlist of the engine's per-monitor error forms (rejectionDetail):
// the engine's message about the monitor's own expression, verified against the stored expression, or a sentence in
// the API's words. Nothing is quoted from an ambiguous match or an unknown form.

import { createHash } from "node:crypto";

import type { EngineStatusFile } from "../engine/status-file.js";
import { stableJson } from "./json.js";
import { nameKey } from "./names.js";
import type { Monitor, Snapshot, TeamRules } from "./types.js";

/** Logged (at error) when the engine refuses the current version and the compiler cannot say which monitor to drop. */
export const ATTRIBUTION_FAILED = "engine rejection not attributed";
/** The most rejections remembered per network. */
export const MAX_REJECTIONS = 100;
/** The longest engine detail kept in a reason. Longer details keep their start and end. */
export const MAX_DETAIL = 600;

/** A monitor the engine refused, remembered so the compiler keeps it out until it changes. */
export interface EngineRejection {
  team: string;
  /** The monitor's name as the team stored it. */
  monitor: string;
  /** monitorFingerprint of the stored definition the engine refused. */
  fingerprint: string;
  /** The engine's engine_version when it refused it. */
  engineVersion: string;
  /** The rules version the engine refused (v<N>). */
  rulesVersion: string;
  /** When the engine first failed to load that version (RFC 3339, from the status file). */
  since: string;
  /** The engine's error for this monitor, cut and cleaned (rejectionDetail). */
  detail: string;
}

/** What the compiler remembers per network, with the revision it was read at. */
export interface RejectionState {
  rejections: EngineRejection[];
  /**
   * The CURRENT version whose compile statuses (each team's left-out monitors) are known to be written. A run that
   * published but could not write them leaves this behind CURRENT, and the next scheduled run writes them.
   */
  statusVersion: string | null;
  /**
   * The format the statuses for `statusVersion` were written in (COMPILE_STATUS_FORMAT, src/compiler/lambda.ts);
   * absent when written before formats were tracked. A scheduled run rewrites statuses written in an older format.
   */
  statusFormat?: number;
  /** Bumped by every write; 0 when nothing was ever written. */
  rev: number;
}

/** A write lost to a concurrent one: the run fails and is retried (SQS, or the next scheduled minute). */
export class RejectionConflict extends Error {
  constructor(network: string) {
    super(`the remembered engine rejections for ${network} changed during this run`);
  }
}

export interface RejectionStore {
  /** The network's remembered state; rev 0 and nothing remembered when none was written. */
  get(network: string): Promise<RejectionState>;
  /**
   * Replaces the state if it is still at `expectedRev`, and returns the new revision; throws RejectionConflict when
   * another run wrote first.
   */
  put(
    network: string,
    state: Pick<RejectionState, "rejections" | "statusVersion" | "statusFormat">,
    expectedRev: number,
  ): Promise<number>;
}

/** Identifies a stored monitor definition: any change to it, enabling and pausing included, changes this. */
export function monitorFingerprint(m: Monitor): string {
  return createHash("sha256").update(stableJson(m)).digest("hex");
}

const prefix = (name: string) => `monitor '${name}' `;

// The engine's URL redaction, applied to the whole
// status file and so to the monitor names inside rules.failing.error. Names are matched in this form: a name holding a
// URL path reaches the error string with that path replaced, and could otherwise fail to match or alias a sibling.
//
// The engine's regexes are Rust's, so two things are spelled out here rather than left to JavaScript. Rust's \s is
// Unicode White_Space, which includes U+0085 and excludes U+FEFF, the reverse of JavaScript's \s; WS is that set.
// Rust's (?i) is Unicode case folding, so ſ (U+017F) matches s and K (U+212A) matches k; the u flag does the same here.
// test/fixtures/engine-redaction.json holds outputs of the engine's own redaction that this must reproduce.
const WS = "\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";

const URL = new RegExp(`(?:https?|wss?)://[^${WS}"\\\\\\u0000-\\u001f]*`, "giu");
const HOST_PORT = /^(?:[a-z0-9.-]+|\[[0-9a-z:.%]+\])(?::[0-9]+)?$/iu;
const TRAILING = new Set([")", "]", "'", ",", ".", ";", ":", ">"]);
const REDACTED = "<redacted>";

function isRedacted(token: string): boolean {
  const at = token.indexOf(REDACTED);
  if (at < 0) return false;
  const head = token.slice(0, at + REDACTED.length);
  if (![...token.slice(at + REDACTED.length)].every((c) => TRAILING.has(c))) return false;
  const i = head.indexOf("://");
  if (i < 0) return false;
  const after = head.slice(i + 3);
  if (after === REDACTED) return true;
  const hostPort = after.slice(0, -REDACTED.length);
  return hostPort.endsWith("/") && HOST_PORT.test(hostPort.slice(0, -1));
}

function redactUrl(token: string): string {
  if (isRedacted(token)) return token;
  let end = token.length;
  while (end > 0 && TRAILING.has(token[end - 1])) end--;
  const url = token.slice(0, end);
  const trailing = token.slice(end);
  const s = url.indexOf("://");
  const scheme = url.slice(0, s < 0 ? 0 : s + 3);
  const after = url.slice(scheme.length);
  const cut = after.search(/[/?#]/);
  const authority = cut < 0 ? after : after.slice(0, cut);
  const rest = cut < 0 ? "" : after.slice(cut);
  const hostPort = authority.includes("@") ? authority.slice(authority.lastIndexOf("@") + 1) : authority;
  if (!HOST_PORT.test(hostPort)) return `${scheme}${REDACTED}${trailing}`;
  if (rest === "" || rest === "/") return `${scheme}${hostPort}${rest}${trailing}`;
  return `${scheme}${hostPort}/${REDACTED}${trailing}`;
}

/** `text` as the engine writes it into its status file. */
export function redactUrls(text: string): string {
  return text.replace(URL, redactUrl);
}

/**
 * The engine names the error string's first error belongs to, from `names` (the rejected version's monitors), matched
 * in their redacted form. Only the start of the string is read (see the header). More than one name matches only when
 * one is a prefix of another (names may hold quotes) or redaction aliases two of them; every name matched then shares
 * the slug the string starts with, so all of them are that team's. Anything else returns none.
 */
export function attributeFirstError(error: string, names: readonly string[]): string[] {
  const hits = [...new Set(names)].filter((n) => error.startsWith(prefix(redactUrls(n))));
  const teams = new Set(hits.map((n) => n.slice(0, n.indexOf(": "))));
  return teams.size === 1 && hits.every((n) => n.includes(": ")) ? hits.sort() : [];
}

const PRINTABLE = /^[ -~]*$/;
const HAS_URL = /(?:https?|wss?):\/\//i;

/**
 * What the team is told about the engine's refusal, from an allowlist of the engine's per-monitor error forms.
 * Nothing is quoted unless the error belongs to exactly this one monitor and its
 * first fragment, bounded at the first "; " before anything else is read, has a known form:
 *
 * - "has an invalid expression '<expr>': <message>", where <expr> is (as redacted) one of the monitor's own stored
 *   expressions: the engine's message is quoted, without the expression, as printable ASCII of at most MAX_DETAIL
 *   characters;
 * - "uses network '<network>', which this service does not watch": said in the API's words, naming the network from
 *   the store.
 *
 * Anything else, including an ambiguous match, gets a fixed sentence.
 */
export function rejectionDetail(error: string, name: string, candidates: number, stored: Monitor): string {
  const generic = "the engine refused to load the rules with it, for a reason the API does not show";
  if (candidates !== 1) return generic;
  const cut = error.indexOf("; ");
  const first = cut < 0 ? error : error.slice(0, cut);
  const lead = prefix(redactUrls(name));
  if (!first.startsWith(lead)) return generic;
  const rest = first.slice(lead.length);
  const expressions = [stored.expression, stored.transaction?.expression].filter(
    (e): e is string => typeof e === "string" && e !== "",
  );
  for (const expr of expressions) {
    const form = `has an invalid expression '${redactUrls(expr)}': `;
    if (rest.startsWith(form)) {
      const message = rest.slice(form.length).trim();
      if (message !== "" && message.length <= MAX_DETAIL && PRINTABLE.test(message) && !HAS_URL.test(message)) {
        return `its expression is invalid: ${message}`;
      }
      return "its expression is invalid";
    }
  }
  if (rest.startsWith(`uses network '`) && rest.includes(`', which this service does not watch`)) {
    return `the engine does not watch network ${stored.network}`;
  }
  return generic;
}

/** The reason compile() records after "the engine rejected this monitor: ". */
export function rejectionReason(r: EngineRejection): string {
  return `${r.detail} (rules version ${r.rulesVersion}, failing since ${r.since}); it stays out of the engine's rules until the monitor is changed`;
}

/** The stored monitor a rejection names, on this network, or undefined. */
function storedMonitor(teams: readonly TeamRules[], team: string, monitor: string, network: string) {
  const t = teams.find((x) => x.slug === team);
  if (!t || !Array.isArray(t.monitors)) return undefined;
  return t.monitors.find(
    (m) => typeof m?.name === "string" && nameKey(m.name) === nameKey(monitor) && m.network === network,
  );
}

export type DropReason = "monitor_gone" | "monitor_changed" | "engine_upgraded";

/**
 * Splits remembered rejections into those still in force and those to drop: the monitor is gone from the network or
 * changed, or the engine reporting fresh status runs another version than the one that refused it. With no fresh
 * status (`engineVersion` null) nothing is dropped for the engine's sake.
 */
export function carryForward(
  stored: readonly EngineRejection[],
  teams: readonly TeamRules[],
  network: string,
  engineVersion: string | null,
): { kept: EngineRejection[]; dropped: { rejection: EngineRejection; why: DropReason }[] } {
  const kept: EngineRejection[] = [];
  const dropped: { rejection: EngineRejection; why: DropReason }[] = [];
  for (const r of stored) {
    const m = storedMonitor(teams, r.team, r.monitor, network);
    const why: DropReason | null = !m
      ? "monitor_gone"
      : monitorFingerprint(m) !== r.fingerprint
        ? "monitor_changed"
        : engineVersion !== null && engineVersion !== r.engineVersion
          ? "engine_upgraded"
          : null;
    if (why) dropped.push({ rejection: r, why });
    else kept.push(r);
  }
  return { kept, dropped };
}

const versionNumber = (v: string): number | null => {
  const m = /^v([1-9][0-9]{0,9})$/.exec(v);
  return m ? Number(m[1]) : null;
};

export type Evidence =
  | { usable: true; status: EngineStatusFile; failing: NonNullable<EngineStatusFile["rules"]["failing"]> }
  | { usable: false; why: "no_status" | "stale" | "not_failing" | "not_current" | "already_active" };

/**
 * Whether the relayed status is evidence about the version CURRENT names now: fresh, failing that exact version,
 * and not running it (or anything newer).
 */
export function rejectionEvidence(
  status: EngineStatusFile | null,
  current: string | null,
  now: number,
  staleSeconds: number,
): Evidence {
  if (!status) return { usable: false, why: "no_status" };
  if (!((now - Date.parse(status.written_at)) / 1000 <= staleSeconds)) return { usable: false, why: "stale" };
  const failing = status.rules.failing;
  if (!failing) return { usable: false, why: "not_failing" };
  if (current === null || failing.version !== current) return { usable: false, why: "not_current" };
  const f = versionNumber(failing.version);
  const a = versionNumber(status.rules.active.version);
  if (f === null || (a !== null && a >= f)) return { usable: false, why: "already_active" };
  return { usable: true, status, failing };
}

export interface Attribution {
  added: EngineRejection[];
  /** The first error names a monitor of the rejected version, but the store's definition has changed since. */
  changed: string[];
  /** Nothing could be attributed (or the cap is reached): the engine keeps its rules and operations must look. */
  unattributed: boolean;
}

/**
 * The new rejections usable evidence supports. `published` is the rejected version's monitor files (publish.ts
 * readPublishedMonitors); `compiled` is the store compiled with the rejections already in force, so a monitor's
 * file there can be compared with the one the engine refused.
 */
export function attribute(
  evidence: Extract<Evidence, { usable: true }>,
  published: Readonly<Record<string, string>>,
  compiled: Pick<Snapshot, "files" | "monitors">,
  teams: readonly TeamRules[],
  remembered: number,
): Attribution {
  const byName = new Map<string, string>();
  for (const [path, text] of Object.entries(published)) {
    try {
      const name = (JSON.parse(text) as { name?: unknown }).name;
      if (typeof name === "string") byName.set(name, path);
    } catch {
      // Not a monitor file this reads; it cannot be attributed.
    }
  }
  const names = attributeFirstError(evidence.failing.error, [...byName.keys()]);
  const added: EngineRejection[] = [];
  const changed: string[] = [];
  for (const name of names) {
    const path = byName.get(name)!;
    const entry = compiled.monitors.find((m) => m.engineName === name && m.file === path);
    const team = entry && teams.find((t) => t.slug === entry.team);
    const stored = team?.monitors[entry!.index];
    if (!entry || !stored || compiled.files[path] !== published[path]) {
      changed.push(name);
      continue;
    }
    added.push({
      team: entry.team,
      monitor: stored.name,
      fingerprint: monitorFingerprint(stored),
      engineVersion: evidence.status.engine_version,
      rulesVersion: evidence.failing.version,
      since: evidence.failing.first_failed_at,
      detail: rejectionDetail(evidence.failing.error, name, names.length, stored),
    });
  }
  if (remembered + added.length > MAX_REJECTIONS) return { added: [], changed, unattributed: true };
  return { added, changed, unattributed: names.length === 0 };
}
