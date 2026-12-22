// A change names the monitors it adds, updates and removes. Applying it here, to the team's
// current list, means a chat never resends the whole list, so a monitor the change does not
// name cannot change. Field validation stays with the plan and apply routes.
import { diff, normalise } from "../domain/monitors.js";
import type { Monitor } from "../domain/types.js";
import { ApiError } from "../errors.js";

type Fields = Record<string, unknown>;

export interface Change {
  add: Fields[];
  update: { name: string; set: Fields }[];
  remove: string[];
}

export type Described =
  | { action: "create"; monitor: unknown }
  | { action: "update"; name: string; fields: Record<string, { from: unknown; to: unknown }> }
  | { action: "delete"; name: string };

const refuse = (message: string) => new ApiError("validation_failed", message);
const quoted = (name: unknown) => JSON.stringify(name);

/** Null clears an optional field. A null expression is a value: it matches everything. */
const withoutNulls = (m: Fields): Fields =>
  Object.fromEntries(Object.entries(m).filter(([k, v]) => v !== null || k === "expression"));

const noChecks = (name: unknown) =>
  refuse(
    `monitor ${quoted(name)} has a check, and Dalmatian does not run checks yet, so it would never alert; leave the monitor out, because without its check it could match far more often (a stored one can be paused or removed, or its check cleared with check: null)`,
  );

/** The team's next list. The monitors the change does not name are the same objects, in the same order. */
export function applyChange(current: Monitor[], change: Change): unknown[] {
  const existing = [...change.update.map((u) => u.name), ...change.remove];
  const seen = new Set<unknown>();
  for (const name of [...change.add.map((m) => m.name), ...existing]) {
    if (seen.has(name)) throw refuse(`monitor ${quoted(name)} is named more than once in the change`);
    seen.add(name);
  }

  const stored = new Set(current.map((m) => m.name));
  for (const name of existing) {
    if (!stored.has(name)) throw refuse(`the team has no monitor named ${quoted(name)}`);
  }
  const added = change.add.map((m) => {
    if (stored.has(m.name as string)) throw refuse(`monitor ${quoted(m.name)} already exists; update it instead`);
    const monitor = withoutNulls(m);
    if (monitor.check !== undefined) throw noChecks(m.name);
    return monitor;
  });

  const sets = new Map(change.update.map((u) => [u.name, u.set]));
  const kept = current
    .filter((m) => !change.remove.includes(m.name))
    .map((m) => {
      const set = sets.get(m.name);
      if (!set) return m;
      if (Object.hasOwn(set, "name")) {
        throw refuse(`monitor ${quoted(m.name)} cannot be renamed; remove it and add it under the new name`);
      }
      const next = withoutNulls({ ...m, ...set });
      const pauses = Object.keys(set).length === 1 && set.enabled === false;
      if (next.check !== undefined && !pauses) throw noChecks(m.name);
      return next;
    });
  return [...kept, ...added];
}

/** What a person reads before they approve: a new monitor whole, and each changed field's old and new value. */
export function describeChange(current: Monitor[], next: unknown[]): Described[] {
  const before = new Map(current.map((m) => [m.name, normalise(m)]));
  const list = next.map(normalise) as Monitor[];
  const after = new Map(list.map((m) => [m.name, m as unknown as Fields]));
  return diff(current, list).changes.map((c): Described => {
    if (c.action === "create") return { action: "create", monitor: after.get(c.name) };
    if (c.action === "delete") return { action: "delete", name: c.name };
    const fields = (c.fields ?? []).map((f) => [
      f,
      { from: before.get(c.name)[f] ?? null, to: after.get(c.name)![f] ?? null },
    ]);
    return { action: "update", name: c.name, fields: Object.fromEntries(fields) };
  });
}
