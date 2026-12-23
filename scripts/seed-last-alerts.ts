// Stores the date of each monitor's latest alert, which `status` shows after the alert itself has expired, for
// monitors that have not alerted since the router began to store it. Also repairs a date the router failed to store
// (its log line "last alert date not stored"), as long as that alert is still kept (src/alerts/README.md#retention).
//
//   npm run seed:last-alerts -- --table lookout-<env>-alerts --account <id> --region <region>
//   npm run seed:last-alerts -- ... --run
//
// It works before the deploy that switches the table's TTL on too: older code never reads these dates.
//
// Without --run it only reads, so use read-only AWS credentials for that. It never changes an alert, only moves a date
// forward, skips monitors and teams that were deleted (it reads the teams table beside the alerts table to know), and
// prints counts only. A date it wrote for a monitor deleted at that moment it removes again, and only while the item
// still holds that date, so the writer role also needs DeleteItem on the alerts table. If that delete is refused, or the
// script is killed just before it, the date stays and a repeat does not remove it; status does not show it. Stop it with
// Ctrl-C and repeat it at any time. --run writes to the deployed table, so it runs only under an operator's approval.
import { TeamStoreChannelSource } from "../src/alerts/channels.js";
import { DynamoTeamStore } from "../src/store/dynamo.js";
import { seedLastAlerts, start } from "./lib/alert-backfill.js";

start("seed-last-alerts", false, (db, target, opts) => {
  const teams = new DynamoTeamStore(db, target.table.replace(/-alerts$/, "-teams"));
  return seedLastAlerts(db, target.table, new TeamStoreChannelSource(teams), opts);
});
