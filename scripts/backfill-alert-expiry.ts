// Gives the alerts stored before the alerts table had a TTL their expiry, 90 days after each alert's own time;
// without it they would never expire (src/alerts/README.md#retention has the order to run things in).
//
//   npm run backfill:alert-expiry -- --table lookout-<env>-alerts --account <id> --region <region>
//   npm run backfill:alert-expiry -- ... --run
//
// Without --run it only reads, so use read-only AWS credentials for that. It sets expires_at and nothing else, only on
// alerts that have none, and prints counts only. Stop it with Ctrl-C and repeat it at any time. --run writes to the
// deployed table, so it runs only under an operator's approval, with a writer role.
import { backfillExpiry, start } from "./lib/alert-backfill.js";

start("backfill-alert-expiry", true, (db, target, opts) => backfillExpiry(db, target.table, opts));
