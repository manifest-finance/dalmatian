// Compile lookout.yaml-style files into an engine snapshot directory, for local engine testing.
//
//   npm run compile-rules -- --chain ethereum_mainnet --out rules [options] acme.yaml [other-team.yaml ...]
//
// Each file is one team in the shape `lookout pull` writes: { team, revision, monitors: [...] }, optionally with
// `team_id`. The snapshot is published to <out>/<next version>/ and <out>/CURRENT is switched to it, which is
// what the hot-reload engine polls (run it with MONITOR_RELOAD_DIR pointing at <out>).
//
// Exit codes: 0 published (or checked) cleanly; 1 monitors were left out, or the engine rejected the snapshot;
// 2 usage or input-shape error. By default any compile error writes nothing; --partial publishes the monitors
// that compiled and still exits 1. --wait polls the engine's reload status (src/compiler/status.ts).

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { parse as parseYaml } from "yaml";

import {
  compile,
  liveFunctions,
  publishSnapshot,
  readCurrentVersion,
  readPublishedMonitors,
  type Check,
  type Monitor,
  type TeamRules,
} from "../src/compiler/index.js";
import { readReloadStatus } from "../src/compiler/status.js";
import { checkError } from "../src/domain/monitors.js";

const USAGE = `usage: compile-rules --chain <slug> --out <dir> [options] <lookout.yaml> [...]

options:
  --chain <slug>         chain to compile for, e.g. ethereum_mainnet (required)
  --out <dir>            reload directory to publish into (required unless --check)
  --chains <a,b,...>     every chain with an engine; monitors on others are rejected (default: --chain)
  --script-root <path>   the reload directory as the engine sees it from its working directory (default: ./rules)
  --team-id <slug=id>    team ID for a slug, repeatable; overrides team_id in the file (default: team_local_<slug>)
  --partial              publish the monitors that compiled even when others were left out (still exits 1)
  --wait <seconds>       after publishing, wait for the engine's reload status for this long
  --check                compile and report only; write nothing
  -h, --help             show this help`;

const MONITOR_KEYS = new Set([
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
]);
const SEVERITIES = new Set(["INFO", "HIGH", "CRITICAL"]);

class InputError extends Error {}

function usage(message: string): never {
  process.stderr.write(`compile-rules: ${message}\n`);
  process.exit(2);
}

/** Checks a monitor against the contract's Monitor shape before anything is cast. */
function toMonitor(raw: unknown, where: string): Monitor {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new InputError(`${where} is not a mapping`);
  const m = raw as Record<string, unknown>;
  for (const key of Object.keys(m)) {
    if (!MONITOR_KEYS.has(key)) throw new InputError(`${where}.${key} is not a monitor field`);
  }
  for (const key of ["name", "network"]) {
    if (typeof m[key] !== "string") throw new InputError(`${where}.${key} must be a string`);
  }
  if ((m.address === undefined) === (m.addresses === undefined)) {
    throw new InputError(`${where} must set exactly one of address and addresses`);
  }
  if (m.address !== undefined && typeof m.address !== "string") {
    throw new InputError(`${where}.address must be a string`);
  }
  for (const key of ["addresses", "events", "functions"]) {
    if (m[key] !== undefined && !(Array.isArray(m[key]) && m[key].every((e) => typeof e === "string"))) {
      throw new InputError(`${where}.${key} must be a list of strings`);
    }
  }
  const t = m.transaction;
  if (t !== undefined && (t === null || typeof t !== "object" || Array.isArray(t))) {
    throw new InputError(`${where}.transaction must be a mapping with status and expression`);
  }
  // A misspelt key would otherwise drop the condition and compile to a monitor that matches every transaction.
  for (const key of Object.keys(t ?? {})) {
    if (key !== "status" && key !== "expression") {
      throw new InputError(`${where}.transaction.${key} is not a transaction field`);
    }
  }
  if (m.expression !== undefined && m.expression !== null && typeof m.expression !== "string") {
    throw new InputError(`${where}.expression must be a string or null`);
  }
  if (typeof m.severity !== "string" || !SEVERITIES.has(m.severity)) {
    throw new InputError(`${where}.severity must be INFO, HIGH or CRITICAL`);
  }
  if (m.channels !== undefined && (!Array.isArray(m.channels) || !m.channels.every((c) => typeof c === "string"))) {
    throw new InputError(`${where}.channels must be a list of strings`);
  }
  if (m.enabled !== undefined && typeof m.enabled !== "boolean") {
    throw new InputError(`${where}.enabled must be true or false`);
  }
  // The whole check is validated with the control plane's own rules (parameters, ranges, unknown keys), so a
  // check the API would refuse is an input error here rather than a compile failure.
  let check: Check | undefined;
  if (m.check !== undefined && m.check !== null) {
    const problem = checkError(m.check);
    if (problem !== null) throw new InputError(`${where}: ${problem}`);
    check = m.check as Check;
  }
  // Defaults as the control plane normalises them: no expression matches every event, enabled unless disabled.
  return {
    name: m.name as string,
    network: m.network as string,
    ...(m.address === undefined ? {} : { address: m.address as string }),
    ...(m.addresses === undefined ? {} : { addresses: m.addresses as string[] }),
    ...(m.events === undefined ? {} : { events: m.events as string[] }),
    ...(m.functions === undefined ? {} : { functions: m.functions as string[] }),
    // The compiler checks the status and the expression; the defaults are the control plane's.
    ...(t === undefined
      ? {}
      : { transaction: { status: "any", expression: null, ...(t as object) } as Monitor["transaction"] }),
    expression: (m.expression ?? null) as string | null,
    ...(check ? { check } : {}),
    severity: m.severity as Monitor["severity"],
    channels: (m.channels ?? []) as string[],
    enabled: m.enabled === undefined ? true : (m.enabled as boolean),
  };
}

function readTeam(file: string, ids: Map<string, string>): TeamRules {
  const doc = parseYaml(readFileSync(file, "utf8")) as Record<string, unknown> | null;
  if (!doc || typeof doc !== "object" || typeof doc.team !== "string") {
    throw new InputError(`${file}: missing "team" (the team slug)`);
  }
  if (!Array.isArray(doc.monitors)) throw new InputError(`${file}: "monitors" must be a list`);
  if (doc.team_id !== undefined && typeof doc.team_id !== "string") {
    throw new InputError(`${file}: "team_id" must be a string`);
  }
  const slug = doc.team;
  return {
    slug,
    id: ids.get(slug) ?? (doc.team_id as string | undefined) ?? `team_local_${slug}`,
    monitors: doc.monitors.map((m, i) => toMonitor(m, `${file}: monitors[${i}]`)),
  };
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      chain: { type: "string" },
      out: { type: "string" },
      chains: { type: "string" },
      "script-root": { type: "string" },
      "team-id": { type: "string", multiple: true },
      partial: { type: "boolean" },
      wait: { type: "string" },
      check: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!values.chain) usage(`--chain is required\n${USAGE}`);
  if (!values.check && !values.out) usage(`--out is required\n${USAGE}`);
  if (!positionals.length) usage(`at least one lookout.yaml is required\n${USAGE}`);
  const waitSeconds = values.wait === undefined ? 0 : Number(values.wait);
  if (!Number.isFinite(waitSeconds) || waitSeconds < 0) usage("--wait expects a number of seconds");

  const ids = new Map<string, string>();
  for (const pair of values["team-id"] ?? []) {
    const eq = pair.indexOf("=");
    if (eq < 1) usage(`--team-id expects slug=id, got ${JSON.stringify(pair)}`);
    ids.set(pair.slice(0, eq), pair.slice(eq + 1));
  }

  let teams: TeamRules[];
  try {
    teams = positionals.map((file) => readTeam(file, ids));
  } catch (e) {
    if (e instanceof InputError) usage(e.message);
    throw e;
  }

  const previousVersion = values.out ? readCurrentVersion(values.out) : null;
  const { snapshot, errors } = compile(teams, values.chain, {
    configuredChains: values.chains ? values.chains.split(",").map((s) => s.trim()) : undefined,
    previousVersion,
    // As the compiler Lambda does: a function declaration already live in the reload directory keeps its place,
    // so a conflicting newcomer is left out instead of the published monitor (compile.ts).
    liveFunctions: liveFunctions(previousVersion ? readPublishedMonitors(values.out!, previousVersion) : {}),
    scriptRoot: values["script-root"],
  });
  const count = snapshot.monitors.length;

  if (errors.length) {
    process.stderr.write(`compile-rules: ${errors.length} error(s); these monitors are left out:\n`);
    process.stderr.write(`${JSON.stringify(errors, null, 2)}\n`);
  }
  if (values.check) {
    const verdict = errors.length ? "errors" : "ok";
    process.stdout.write(`${verdict}: ${count} monitor(s) compile for ${values.chain} as ${snapshot.version}\n`);
    return errors.length ? 1 : 0;
  }
  if (errors.length && !values.partial) {
    process.stderr.write("compile-rules: nothing was written (use --partial to publish the rest)\n");
    return 1;
  }

  const target = publishSnapshot(values.out!, snapshot);
  process.stdout.write(`published ${snapshot.version} (${count} monitor(s)) to ${target}\n`);

  let engineRejected = false;
  if (waitSeconds > 0) {
    const deadline = Date.now() + waitSeconds * 1000;
    let status = readReloadStatus(values.out!, snapshot);
    while (status.state === "pending" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000));
      status = readReloadStatus(values.out!, snapshot);
    }
    if (status.state === "active") {
      process.stdout.write(`engine activated ${snapshot.version}\n`);
    } else if (status.state === "rejected") {
      engineRejected = true;
      process.stderr.write(
        `compile-rules: the engine rejected ${snapshot.version} and is still running ${status.activeVersion}:\n`,
      );
      process.stderr.write(`${JSON.stringify(status.errors, null, 2)}\n`);
    } else {
      process.stdout.write(
        `engine acceptance unconfirmed: no status for ${snapshot.version} after ${waitSeconds}s (an engine that does not report per-version status never writes one)\n`,
      );
    }
  } else {
    process.stdout.write("engine acceptance is not checked; use --wait <seconds> to wait for the engine's status\n");
  }
  return errors.length || engineRejected ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    process.stderr.write(`compile-rules: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(2);
  },
);
