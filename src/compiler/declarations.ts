// Function declarations across teams: the plan-time check and the live declarations the compiler defers to.
//
// The engine decodes a call with the first contract spec it holds for the transaction's address, across every
// monitor of every team (compile.ts). So every function declaration on an address is shared state: one
// declaration per signature, and at most MAX_FUNCTIONS_PER_ADDRESS of them. Monitors that are already stored
// keep their declarations. A newcomer is refused at plan and apply when it would conflict with another team's
// stored declaration or push an address past the budget. Other teams' declarations come from an index entry per
// address (SharedFunctions), which apply writes in the same transaction as the team's monitors on condition that
// the entry is unchanged since it was read, so two concurrent applies are never both admitted. The compiler, which
// can still meet a conflict between monitors stored before the index, keeps the declaration the live snapshot holds.
//
// Only enabled monitors hold declarations: a disabled monitor is not compiled, so it neither blocks a newcomer
// nor is protected, and enabling it again is checked like any new declaration. One team may hold at most
// MAX_FUNCTIONS_PER_TEAM_PER_ADDRESS of an address's functions.
//
// Messages never describe another team's monitors: they say only that another team declares the function.

import { parseFunction, type SpecFunction, type SpecParam } from "./event.js";
import type { Monitor } from "./types.js";

/** Distinct function declarations on one address, over every monitor of every team that watches it. */
export const MAX_FUNCTIONS_PER_ADDRESS = 64;

/**
 * Distinct function declarations one team's monitors may hold on one address: a quarter of the address's budget,
 * so no team can squat a popular contract and shut every other team's function monitors out of it.
 */
export const MAX_FUNCTIONS_PER_TEAM_PER_ADDRESS = 16;

/** The parts of a stored monitor that declare functions, as the plan-time check reads other teams' monitors. */
export interface FunctionDeclarations {
  network: string;
  addresses: readonly string[];
  functions: readonly string[];
}

/** One function declaration on one address. `params` is the parameter names joined with commas. */
interface Declaration {
  network: string;
  address: string;
  signature: string;
  params: string;
}

/**
 * The function declarations the live snapshot holds: address (lowercased) → canonical signature → parameter
 * names joined with commas. Every monitor on an address carries the same entries, so this is what the engine
 * decodes with.
 */
export type LiveFunctions = ReadonlyMap<string, ReadonlyMap<string, string>>;

/**
 * A monitor's function declarations, or null when it declares none. A disabled monitor declares none: it is not
 * compiled, so it claims nothing on the address.
 */
export function functionDeclarations(m: Monitor): FunctionDeclarations | null {
  if (m.enabled === false || !Array.isArray(m.functions) || !m.functions.length) return null;
  const addresses = m.addresses ?? (typeof m.address === "string" ? [m.address] : []);
  return { network: m.network, addresses, functions: m.functions };
}

function declarationsOf(d: FunctionDeclarations | null): Declaration[] {
  if (!d) return [];
  const out: Declaration[] = [];
  for (const text of d.functions) {
    const parsed = parseFunction(text);
    // An unparseable declaration is the compiler's to report; it declares nothing here.
    if (!parsed.ok) continue;
    for (const address of d.addresses) {
      out.push({
        network: d.network,
        address: address.toLowerCase(),
        signature: parsed.fn.signature,
        params: parsed.fn.params.join(),
      });
    }
  }
  return out;
}

const onAddress = (d: Declaration) => `${d.network} ${d.address}`;
const bySignature = (d: Declaration) => `${onAddress(d)} ${d.signature}`;
const exact = (d: Declaration) => `${bySignature(d)} ${d.params}`;

/**
 * Whether `next` declares a function, on some address, that the team's stored monitors do not already declare
 * with the same parameter names. Only then does the plan need other teams' declarations.
 */
export function introducesFunctions(next: readonly Monitor[], stored: readonly Monitor[]): boolean {
  const have = new Set(stored.flatMap((m) => declarationsOf(functionDeclarations(m))).map(exact));
  return next.some((m) => declarationsOf(functionDeclarations(m)).some((d) => !have.has(exact(d))));
}

export interface CrossTeamError {
  /** Position of the monitor in `next`. */
  index: number;
  monitor: string;
  message: string;
}

/**
 * Why `next` cannot be stored given other teams' stored declarations. A declaration the team already has stored,
 * with the same parameter names, is never refused: incumbents win, including over a conflict stored before the
 * index existed.
 *
 * - Conflict: a new declaration of a signature another team declares on the same address with other names.
 * - Budget: a new signature on an address whose distinct signatures, across this team's next set and every other
 *   team's stored set, would exceed MAX_FUNCTIONS_PER_ADDRESS. Every monitor that adds one is refused, once per
 *   address: none of the new signatures has a better claim than another.
 * - Team cap: a signature new to the team on an address where the team's next set would hold more than
 *   MAX_FUNCTIONS_PER_TEAM_PER_ADDRESS distinct signatures, counting ones other teams also declare.
 *
 * Only enabled monitors count, in `next`, `stored` and `others` alike (functionDeclarations).
 * Conflicts inside one team are the compiler's own check (compile.ts), run on the team alone.
 */
export function crossTeamFunctionErrors(
  next: readonly Monitor[],
  stored: readonly Monitor[],
  others: readonly FunctionDeclarations[],
): CrossTeamError[] {
  const own = stored.flatMap((m) => declarationsOf(functionDeclarations(m)));
  const ownExact = new Set(own.map(exact));
  const ownSignatures = new Set(own.map(bySignature));

  const theirs = new Map<string, Set<string>>();
  const signaturesOn = new Map<string, Set<string>>();
  const add = (map: Map<string, Set<string>>, key: string, value: string) =>
    map.set(key, (map.get(key) ?? new Set()).add(value));
  const theirSignatures = new Set<string>();
  for (const d of others.flatMap(declarationsOf)) {
    add(theirs, bySignature(d), d.params);
    add(signaturesOn, onAddress(d), d.signature);
    theirSignatures.add(bySignature(d));
  }

  const declared = next.map((m) => declarationsOf(functionDeclarations(m)));
  const teamOn = new Map<string, Set<string>>();
  for (const d of declared.flat()) {
    add(signaturesOn, onAddress(d), d.signature);
    add(teamOn, onAddress(d), d.signature);
  }

  const errors: CrossTeamError[] = [];
  const seen = new Set<string>();
  const report = (index: number, message: string) => {
    const key = `${index} ${message}`;
    if (!seen.has(key)) errors.push({ index, monitor: next[index].name, message });
    seen.add(key);
  };
  declared.forEach((decls, index) => {
    for (const d of decls) {
      if (ownExact.has(exact(d))) continue;
      const names = theirs.get(bySignature(d));
      if (names && [...names].some((p) => p !== d.params)) {
        report(
          index,
          `function ${d.signature} on ${d.address} (${d.network}) is already declared by another team with different parameter names; the engine keeps one declaration per address, so a new declaration must use the same parameter names (usually the contract's verified ABI names)`,
        );
      }
      const isNewSignature = !ownSignatures.has(bySignature(d)) && !theirSignatures.has(bySignature(d));
      if (isNewSignature && signaturesOn.get(onAddress(d))!.size > MAX_FUNCTIONS_PER_ADDRESS) {
        report(
          index,
          `the functions this set adds on ${d.address} (${d.network}) would take the address past ${MAX_FUNCTIONS_PER_ADDRESS} distinct functions across every team's monitors, the most the engine holds for one address`,
        );
      }
      if (!ownSignatures.has(bySignature(d)) && teamOn.get(onAddress(d))!.size > MAX_FUNCTIONS_PER_TEAM_PER_ADDRESS) {
        report(
          index,
          `the functions this set adds on ${d.address} (${d.network}) would give this team more than ${MAX_FUNCTIONS_PER_TEAM_PER_ADDRESS} distinct functions there; one team may hold at most ${MAX_FUNCTIONS_PER_TEAM_PER_ADDRESS} of the ${MAX_FUNCTIONS_PER_ADDRESS} the engine holds for one address, so other teams can watch it too`,
        );
      }
    }
  });
  return errors;
}

/**
 * The function declarations in a published snapshot's monitor files (`monitors/*.json`, keyed by path), which
 * the compiler keeps when a newcomer conflicts with them. Entries it cannot read are skipped: an empty result
 * only means no declaration is protected.
 */
export function liveFunctions(files: Readonly<Record<string, string>>): LiveFunctions {
  const out = new Map<string, Map<string, string>>();
  for (const [path, text] of Object.entries(files)) {
    if (!path.startsWith("monitors/")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    const addresses = (parsed as { addresses?: unknown }).addresses;
    if (!Array.isArray(addresses)) continue;
    for (const a of addresses as { address?: unknown; contract_spec?: unknown }[]) {
      if (typeof a?.address !== "string" || !Array.isArray(a.contract_spec)) continue;
      const address = a.address.toLowerCase();
      for (const entry of a.contract_spec as { type?: unknown; name?: unknown; inputs?: unknown }[]) {
        if (entry?.type !== "function" || typeof entry.name !== "string" || !Array.isArray(entry.inputs)) continue;
        const inputs = entry.inputs as SpecParam[];
        const signature = `${entry.name}(${inputs.map(canonicalType).join(",")})`;
        const map = out.get(address) ?? new Map<string, string>();
        if (!map.has(signature)) map.set(signature, inputs.map((p) => p.name).join());
        out.set(address, map);
      }
    }
  }
  return out;
}

/** The canonical type of a contract-spec input, as event.ts derives it from the declaration. */
function canonicalType(p: SpecParam): string {
  if (typeof p?.type !== "string") return "";
  if (p.type.startsWith("tuple")) {
    return `(${(p.components ?? []).map(canonicalType).join(",")})${p.type.slice("tuple".length)}`;
  }
  return p.type;
}

/**
 * The stored index of one address's function declarations across every team (store: shared functions), which
 * plan and apply read by key instead of reading other teams' monitors. `declarations` is keyed by canonical
 * signature and parameter names (`<signature> <params>`), each with one declaration text that declares it and the
 * teams whose enabled monitors declare it. `version` is 0 for an address no team declares a function on; apply
 * writes the entry back on condition that the version is unchanged, together with the team's monitors, so two
 * applies that read the same entry cannot both be admitted.
 */
export interface SharedFunctions {
  network: string;
  address: string;
  version: number;
  declarations: Readonly<Record<string, { text: string; teams: readonly string[] }>>;
}

export interface AddressKey {
  network: string;
  address: string;
}

const addressKey = (k: AddressKey) => `${k.network} ${k.address}`;

/** A team's declarations on each address: "<network> <address>" → declaration key → a text that declares it. */
/**
 * A declaration rebuilt from its parsed spec, single-spaced: what the index stores instead of the text the team
 * wrote, so whitespace and other padding never take shared bytes. It parses back to the same signature and
 * parameter names.
 */
export function canonicalDeclaration(spec: SpecFunction): string {
  const param = (p: SpecParam): string => {
    const type = p.type.startsWith("tuple")
      ? `(${(p.components ?? []).map(param).join(", ")})${p.type.slice("tuple".length)}`
      : p.type;
    return p.name ? `${type} ${p.name}` : type;
  };
  return `function ${spec.name}(${spec.inputs.map(param).join(", ")})`;
}

function contributions(monitors: readonly Monitor[]): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const m of monitors) {
    const d = functionDeclarations(m);
    if (!d) continue;
    for (const text of d.functions) {
      const parsed = parseFunction(text);
      if (!parsed.ok) continue;
      const key = `${parsed.fn.signature} ${parsed.fn.params.join()}`;
      for (const address of d.addresses) {
        const on = `${d.network} ${address.toLowerCase()}`;
        const map = out.get(on) ?? new Map<string, string>();
        if (!map.has(key)) map.set(key, canonicalDeclaration(parsed.fn.spec));
        out.set(on, map);
      }
    }
  }
  return out;
}

/**
 * The addresses where the team's declarations differ between its stored set and `next`: the index entries an
 * apply of `next` reads, checks against and writes. Renaming a monitor, or changing anything but its function
 * declarations, its addresses and whether it is enabled, changes none.
 */
export function changedFunctionAddresses(stored: readonly Monitor[], next: readonly Monitor[]): AddressKey[] {
  const before = contributions(stored);
  const after = contributions(next);
  const out: AddressKey[] = [];
  for (const on of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(on) ?? new Map<string, string>();
    const b = after.get(on) ?? new Map<string, string>();
    if (a.size !== b.size || [...b.keys()].some((k) => !a.has(k))) {
      const [network, address] = on.split(" ");
      out.push({ network, address });
    }
  }
  return out.sort((x, y) => addressKey(x).localeCompare(addressKey(y)));
}

/** Other teams' declarations in the index entries, in the shape crossTeamFunctionErrors reads. */
export function othersInIndex(entries: readonly SharedFunctions[], slug: string): FunctionDeclarations[] {
  const out: FunctionDeclarations[] = [];
  for (const e of entries) {
    for (const d of Object.values(e.declarations)) {
      if (d.teams.some((t) => t !== slug))
        out.push({ network: e.network, addresses: [e.address], functions: [d.text] });
    }
  }
  return out;
}

/**
 * The entries with the team's declarations replaced by those of `next`, for apply to write back with the versions
 * it read. A declaration no team holds any more is dropped, so deleting or disabling the last monitor that declares
 * a function releases it; an entry left with no declarations is kept, empty, as a tombstone.
 */
export function withTeamFunctions(
  entries: readonly SharedFunctions[],
  slug: string,
  next: readonly Monitor[],
): SharedFunctions[] {
  const mine = contributions(next);
  return entries.map((e) => {
    const declarations: Record<string, { text: string; teams: string[] }> = {};
    for (const [key, d] of Object.entries(e.declarations)) {
      const teams = d.teams.filter((t) => t !== slug);
      if (teams.length) declarations[key] = { text: d.text, teams };
    }
    for (const [key, text] of mine.get(addressKey(e)) ?? []) {
      const d = declarations[key] ?? { text, teams: [] };
      declarations[key] = { text: d.text, teams: [...d.teams, slug].sort() };
    }
    return { ...e, declarations };
  });
}

/**
 * Merges teams' stored monitors into index entries, for building the index from monitors stored before it existed
 * (scripts/index-functions.ts). Union only: a team already listed stays listed.
 */
export function mergeStoredFunctions(
  entry: SharedFunctions,
  teams: ReadonlyArray<{ slug: string; monitors: readonly Monitor[] }>,
): SharedFunctions {
  const declarations: Record<string, { text: string; teams: string[] }> = {};
  for (const [key, d] of Object.entries(entry.declarations)) declarations[key] = { text: d.text, teams: [...d.teams] };
  for (const t of teams) {
    for (const [key, text] of contributions(t.monitors).get(addressKey(entry)) ?? []) {
      const d = (declarations[key] ??= { text, teams: [] });
      if (!d.teams.includes(t.slug)) d.teams = [...d.teams, t.slug].sort();
    }
  }
  return { ...entry, declarations };
}

/** Every address the monitors declare a function on. */
export function functionAddresses(monitors: readonly Monitor[]): AddressKey[] {
  return [...contributions(monitors).keys()].map((on) => {
    const [network, address] = on.split(" ");
    return { network, address };
  });
}

/**
 * An upper bound on the bytes an index entry takes as a DynamoDB item: the declarations as stored (JSON), its key
 * and the other attributes, with their names.
 */
export function sharedEntryBytes(e: SharedFunctions): number {
  const b = (x: string) => Buffer.byteLength(x, "utf8");
  return b(JSON.stringify(e.declarations)) + 2 * (b(e.network) + b(e.address)) + 128;
}

/**
 * The bytes one team's declarations take in an index entry: each declaration it holds, counted whole (key and
 * text) for every team holding it, plus its name in the teams list. One team may take at most a quarter of an
 * entry's bound (MAX_SHARED_ENTRY_BYTES / 4), as it may hold at most a quarter of the address's functions.
 */
export function teamShareBytes(e: SharedFunctions, slug: string): number {
  const b = (x: string) => Buffer.byteLength(x, "utf8");
  let total = 0;
  for (const [key, d] of Object.entries(e.declarations)) {
    if (d.teams.includes(slug)) total += b(key) + b(d.text) + b(slug) + 16;
  }
  return total;
}
