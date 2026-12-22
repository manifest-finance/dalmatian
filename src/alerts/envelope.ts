// Envelope validation: schema -> generated types -> validateEnvelope.
// The schema is schema/lookout.alert.v1.json, and the two formats
// it uses are defined here rather than pulling in ajv-formats.
import { Ajv2020 } from "ajv/dist/2020.js";
import schema from "../../schema/lookout.alert.v1.json" with { type: "json" };
import type { LookoutAlertEnvelope, Severity } from "./generated/envelope.js";

export type { LookoutAlertEnvelope, Severity };

/** A validated alert: the schema's `then` branch guarantees these fields. */
export type AlertEnvelope = LookoutAlertEnvelope & {
  kind: "alert";
  team_id: string;
  monitor: string;
  tx_hash: string;
  /** Absent when the match has no event: a function call, or the transaction alone. */
  log_index?: number;
  severity: Severity;
  summary: string;
};

/** A validated engine heartbeat: the schema's `else` branch forbids the alert fields. */
export type HeartbeatEnvelope = Pick<LookoutAlertEnvelope, "schema" | "source" | "network" | "occurred_at"> & {
  kind: "heartbeat";
  block_number?: number;
};

export type Envelope = AlertEnvelope | HeartbeatEnvelope;

// RFC 3339 date-time with a required offset. Every component is range-checked,
// day-of-month against the month and leap year: Date.parse alone rolls an
// impossible date over (2026-02-30 reads as 2 March). A leap second (:60) is
// refused because the router converts the time with Date, which cannot read it.
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-](\d{2}):(\d{2}))$/i;

export function isDateTime(s: string): boolean {
  const m = DATE_TIME.exec(s);
  if (!m) return false;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const offsetOk = m[9] === undefined || (Number(m[9]) <= 23 && Number(m[10]) <= 59);
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= days[month - 1] &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    offsetOk &&
    !isNaN(Date.parse(s))
  );
}

// strictRequired is off because the `then` branch requires properties declared
// at the top level rather than inside `then`. Every other
// strict-mode check stays on.
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
ajv.addFormat("date-time", { type: "string", validate: isDateTime });
const check = ajv.compile<LookoutAlertEnvelope>(schema);

export type ValidationResult = { ok: true; value: Envelope } | { ok: false; errors: string[] };

export function validateEnvelope(input: unknown): ValidationResult {
  if (check(input)) {
    return { ok: true, value: input as Envelope };
  } else {
    const errors = (check.errors ?? []).map((e) => `${e.instancePath || "(root)"} ${e.message ?? "is invalid"}`.trim());
    return { ok: false, errors };
  }
}
