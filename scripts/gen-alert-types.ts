// Generate src/alerts/generated/envelope.ts from schema/lookout.alert.v1.json.
// `--check` fails CI when the
// committed types are stale.
import { readFileSync, writeFileSync } from "node:fs";
import { compileFromFile } from "json-schema-to-typescript";

const out = "src/alerts/generated/envelope.ts";
const ts = await compileFromFile("schema/lookout.alert.v1.json", {
  bannerComment: "/* Generated from schema/lookout.alert.v1.json by scripts/gen-alert-types.ts. Do not edit. */",
  additionalProperties: false,
  // Keep `fields` a plain array rather than a union of tuples.
  ignoreMinAndMaxItems: true,
});
const extra = `
export type EnvelopeKind = LookoutAlertEnvelope["kind"];
export type Severity = NonNullable<LookoutAlertEnvelope["severity"]>;
`;
const content = ts + extra;
if (process.argv.includes("--check")) {
  if (readFileSync(out, "utf8") !== content) {
    console.error(`${out} is stale. Run npm run gen:alert-types.`);
    process.exit(1);
  }
} else {
  writeFileSync(out, content);
}
