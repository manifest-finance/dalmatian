// Builds the index of shared function declarations from the monitors already stored (src/store/dynamo.ts,
// functions items), for a teams table whose monitors were applied before apply maintained the index.
//
//   AWS_PROFILE=<writer> npm run index-functions -- --table <teams table> [--region <region>]
//
// One consistent scan of the team items, then one conditional write per address that a stored, enabled monitor
// declares a function on, then the marker apply requires. Until the marker exists, plan and apply refuse every set
// that changes function declarations, so the scanned monitors cannot change underneath it; rerunning an
// interrupted build is safe. Once the marker exists it refuses to run, since apply maintains the index from then on.
// A new, empty table needs one run too, which only writes the marker. One build runs at a time, under a lock that
// each of its writes requires; --takeover replaces the lock of a build that has stopped (it then writes nothing). It writes to the deployed table, so it runs
// only under an operator's approval, with a writer role.

import { parseArgs } from "node:util";

import { documentClient, DynamoTeamStore } from "../src/store/dynamo.js";

const USAGE = "usage: index-functions --table <teams table> [--region <region>] [--takeover]";

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: { table: { type: "string" }, region: { type: "string" }, takeover: { type: "boolean" } },
  });
  if (!values.table) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const db = documentClient({
    region: values.region ?? process.env.AWS_REGION,
    endpoint: process.env.DYNAMODB_ENDPOINT || undefined,
  });
  const written = await new DynamoTeamStore(db, values.table).indexStoredFunctions({ takeover: values.takeover });
  process.stdout.write(`index-functions: wrote ${written} entr${written === 1 ? "y" : "ies"} to ${values.table}\n`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    process.stderr.write(`index-functions: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  },
);
