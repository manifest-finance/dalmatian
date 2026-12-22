// The text get_guide returns: how to choose and write a monitor from a chat. patterns.md is a
// byte-for-byte copy of dalmatian-skills skills/dalmatian-monitor/patterns.md. Both files sit beside
// this module in source and beside the bundle when deployed (scripts/build.ts).
import { readFileSync } from "node:fs";

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8").trim();

/** `schema` is GET /v1/schema. Its checks are left out, because the tools refuse a monitor with one. */
export function guideText(schema: { fields: Record<string, unknown>; checks?: unknown }): string {
  const usable = { ...schema, checks: undefined, fields: { ...schema.fields, check: undefined } };
  const shown = JSON.stringify(usable, null, 1);
  return `${read("./guide.md")}\n\n${read("./patterns.md")}\n\n# Schema\n\n\`\`\`json\n${shown}\n\`\`\`\n`;
}
