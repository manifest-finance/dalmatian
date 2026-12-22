// Generate src/contract/spec.generated.ts from api/openapi.yaml, so the contract
// is bundled into the Lambda as code and the response validator needs no file
// at runtime. `--check` fails when the committed file has drifted.
import { readFileSync, writeFileSync } from "node:fs";
import { parse } from "yaml";

const SOURCE = "api/openapi.yaml";
const TARGET = "src/contract/spec.generated.ts";

export function render(yamlText: string): string {
  const doc = parse(yamlText);
  return [
    `// Generated from ${SOURCE} by \`npm run gen:contract\`. Do not edit.`,
    "/* eslint-disable */",
    `export const spec: any = ${JSON.stringify(doc, null, 2)};`,
    "",
  ].join("\n");
}

const out = render(readFileSync(SOURCE, "utf8"));
if (process.argv.includes("--check")) {
  if (readFileSync(TARGET, "utf8") !== out) {
    console.error(`${TARGET} is out of date with ${SOURCE}; run npm run gen:contract`);
    process.exit(1);
  }
  console.log(`${TARGET} matches ${SOURCE}`);
} else {
  writeFileSync(TARGET, out);
  console.log(`wrote ${TARGET}`);
}
