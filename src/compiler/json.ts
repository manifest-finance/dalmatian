// Deterministic JSON: keys sorted at every level, two-space indent, trailing newline. This is the byte layout
// of the hand-written fixtures (Python json.dumps(sort_keys=True, indent=2)) for ASCII content.

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

/** One-line JSON with keys sorted at every level: a value inside another file, such as a trigger argument. */
export function compactJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

export function stableJson(value: unknown): string {
  return `${JSON.stringify(sortKeys(value), null, 2)}\n`;
}
