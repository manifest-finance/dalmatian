// Usage per team per day, from the usage-rollup items. Operator-only: it reads the teams table
// with the caller's AWS credentials (the read-only profile is enough), and there is no API route for it.
//
//   npx tsx scripts/usage-report.ts --table lookout-<env>-teams --from 2026-12-01 [--to 2026-12-07]
//   ... --json        one JSON object per team-day instead of the table
import { parseArgs } from "node:util";
import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import { documentClient } from "../src/store/dynamo.js";
import { usagePk, type UsageItem } from "../src/usage/rollup.js";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function days(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

const top = (m: Record<string, number>, k = 3) =>
  Object.entries(m)
    .sort((a, b) => b[1] - a[1])
    .slice(0, k)
    .map(([name, n]) => `${name}=${n}`)
    .join(" ");

export function render(items: UsageItem[]): string {
  const rows = items.map((i) => [
    i.day,
    i.team,
    String(i.requests),
    String(i.applies),
    top(i.by_command),
    top(i.by_skill),
  ]);
  const head = ["DAY", "TEAM", "REQUESTS", "APPLIES", "TOP COMMANDS", "TOP SKILLS"];
  const widths = head.map((h, c) => Math.max(h.length, ...rows.map((r) => r[c].length)));
  return (
    [head, ...rows]
      .map((r) =>
        r
          .map((v, c) => v.padEnd(widths[c]))
          .join("  ")
          .trimEnd(),
      )
      .join("\n") + "\n"
  );
}

async function main() {
  const { values } = parseArgs({
    options: { table: { type: "string" }, from: { type: "string" }, to: { type: "string" }, json: { type: "boolean" } },
  });
  const from = values.from;
  const to = values.to ?? from;
  if (!values.table || !from || !to || !DAY.test(from) || !DAY.test(to)) {
    console.error("usage: usage-report.ts --table <teams table> --from yyyy-mm-dd [--to yyyy-mm-dd] [--json]");
    process.exit(2);
  }
  const doc = documentClient();
  const items: UsageItem[] = [];
  for (const day of days(from, to)) {
    let start: Record<string, unknown> | undefined;
    do {
      const r = await doc.send(
        new QueryCommand({
          TableName: values.table,
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: { ":pk": usagePk(day) },
          ExclusiveStartKey: start,
        }),
      );
      items.push(...((r.Items ?? []) as UsageItem[]));
      start = r.LastEvaluatedKey;
    } while (start);
  }
  if (values.json) {
    for (const i of items) process.stdout.write(JSON.stringify(i) + "\n");
  } else {
    process.stdout.write(items.length === 0 ? "no usage recorded\n" : render(items));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
