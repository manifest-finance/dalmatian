# Alert path

The router and its helpers, built as Lambda-shaped handlers that run and test locally. The infrastructure it runs on is in [`infra/`](../../infra/README.md).

```text
engine notify script
  └─ lookout.alert.v1 envelope ─▶ EventBridge bus ─▶ router queue (SQS)
                                                       │
                                     router.ts  ◀──────┘
                                       1. validate (envelope.ts)        malformed ─▶ ops alarm, not retried
                                       2. heartbeat? ─▶ dead-man lastSeen (deadman.ts)
                                       3. dedupe on (team, monitor, tx, log_index) (state.ts)
                                       4. record history (history.ts)    before any delivery
                                       5. channels for this team now (channels.ts)
                                       6. per channel, in its destination's lane (lanes.ts, dispatch.ts),
                                        under the delivery record's lease (state.ts):
                                            decrypt secret ─▶ deliver (deliver.ts, render.ts, sinks/)
                                            retryable ─▶ next-step retry job (retry.ts) ─▶ retry-handler.ts
                                            permanent ─▶ dead letter + channel marked unhealthy
                                            8th failure or older than 6 h ─▶ dead letter
dead-man sweep (not deployed; see Operations) ─▶ ops alarm when an engine's heartbeats stop
```

## Tables

- **History**: the control plane's `alerts` table, written through its own `AlertStore` (`src/store`), so `/alerts` and `/status` read exactly what the router wrote. `record` is idempotent in both stores (conditional put on `team` + `<ISO time>#<id>`), and the id is derived from (team, monitor, tx, log_index), so a retry never doubles an alert. `log_index` is stored but not returned by the API. Alerts expire after 90 days ([Retention](#retention)).
- **State**: `pk` only, TTL on `expires_at`. `dedupe#<alertId>` and `evt#<alertId>#<channel>` live 7 days, `fold#[team,channel,monitor]` (the last burst, open or closed, and the latest resolve applied) 2 days; `deadman#<entry>` and `health#[team,channel]` never expire. Replays after the 7 days (TTL deletion is lazy, so possibly later) are delivered again. Memory state is process-local.

`dynamo-tables.ts` defines the state table (the alerts table is in `src/store/dynamo-tables.ts`); the OpenTofu module must match both.

## Retention

An alert is kept for 90 days after its own time (`ALERT_RETENTION_DAYS`, `src/domain/alert-retention.ts`). `record` stores `expires_at`, the table's TTL attribute. DynamoDB can take days to delete an expired item, so every read also bounds the age itself. Point-in-time recovery can restore the table to any moment of the last 35 days, and with it an alert deleted since.

The date of each monitor's latest alert outlives the alert, for `last_alert_at`: one item per monitor under `team` = `last#<slug>`, `sk` = `<monitor>`, with no expiry. The router writes it beside the deliveries (`keepLastAlerts` in `router.ts`), at most 2 s and best effort: a failure logs `last alert date not stored` and changes nothing else. An apply removes the dates of the monitors it deletes, and of those it creates, whose name may have been used before; a failure there logs `last alert dates not removed`.

Four things can leave a deleted monitor's date (its name and a time) behind. `status` does not show it, and creating a monitor under that name removes it:

- The apply's removal failed.
- The router looked the monitor up before the delete and wrote the date after it. This is left open. A transaction that also checks the team item can make an apply fail with a conflict while alerts arrive. A second look at the monitor, then a delete, would work, and its permission could be limited to the `last#` partitions; but it adds a read for every date written and a right to delete to the alert path, for a name and a time that nobody is shown.
- `seed:last-alerts --run` wrote the date just after the delete, and its own removal was refused or it was killed before it. Running it again does not help: it now finds the monitor deleted and skips it.
- The sweeper removed an unclaimed team that still had monitors. It does not remove dates, and the slug is never used again, so these stay.

### Alerts stored before the TTL

An alert stored without `expires_at` never expires, and a monitor that has not alerted since has no stored date. Two scripts fix that, once per environment. Both only read unless given `--run`, print counts only, refuse another account or any table but an alerts table with the expected keys, write at 25 items a second (`--rate`), and can be stopped and repeated at any point. The backfill's `--run` also refuses until the table's TTL is on. If the table already holds alerts more than 90 days old, also do step 2 once before step 1: from the deploy on, `status` reads no alert that old, so without a stored date it shows none. In order:

1. Deploy the version with the TTL. The deploy switches the TTL on before it updates the Lambdas. That is harmless: until then the old code stores alerts without an expiry, and step 3 covers them. Then check that it is on (`TimeToLiveStatus` is `ENABLED` and `AttributeName` is `expires_at`), and count what is left to do. Both only read:

   ```sh
   aws dynamodb describe-time-to-live --region <region> --table-name lookout-<env>-alerts
   aws dynamodb scan --region <region> --table-name lookout-<env>-alerts --select COUNT \
     --filter-expression 'attribute_exists(team_monitor) AND attribute_not_exists(expires_at)'
   ```

   Once the first alert after the deploy has arrived, check that the router could store its date. This prints nothing when it could:

   ```sh
   aws logs filter-log-events --region <region> --log-group-name /aws/lambda/lookout-<env>-router \
     --start-time <deploy time, epoch ms> --filter-pattern '"last alert date not stored"' \
     --query 'events[].message' --output text
   ```

   `internal TimedOut` in a line is one slow write, which the monitor's next alert or step 2 repairs. `internal AccessDeniedException` means the router's role lacks `dynamodb:UpdateItem` on the alerts table, and every date is being lost.

2. Store the last-alert dates, before any alert can expire. First a dry run with read-only credentials, then the same with `--run` and a writer role, which also needs `dynamodb:DeleteItem` on the alerts table: the script removes a date it has just written if the monitor was deleted at that moment. If it stops there with `AccessDeniedException`, that one date stays, also after a repeat. Repeat the dry run: `missing` is 0.

   ```sh
   npm run seed:last-alerts -- --table lookout-<env>-alerts --account <account id> --region <region>
   ```

3. Set the expiry, the same way. `missing_past_90_days` in the dry run is how many alerts DynamoDB then deletes within days, for good. After the run, the dry run's `missing` and the count from step 1 both equal `unreadable`, which is 0 unless some alert's time cannot be read.

   ```sh
   npm run backfill:alert-expiry -- --table lookout-<env>-alerts --account <account id> --region <region>
   ```

A run that ends with exit code 1 was stopped or failed, and is safe to repeat, or met alerts whose `at` is not a full ISO time (`unreadable`), which it leaves as they are. A mistyped argument prints the usage and ends with exit code 2.

Reverting the TTL change does not switch the TTL off, and alerts that have an expiry still expire: the AWS provider takes a missing `ttl` block as no change. To stop deletion, set `enabled = false` in the block (`infra/dynamodb.tf`) and deploy that. Run step 3 again after rolling back past the TTL change and forward again: the older router stores alerts without an expiry. Run step 2 again if the router logged `last alert date not stored`; it works while that alert is still kept.

## Isolation

Each destination (one team's channel) has its own lane with one request in flight; lanes share a global cap of 16 per invocation, and a lane takes a global slot only once it is at the head of its own queue. A 429 with a long Retry-After puts only that destination in backoff: its other deliveries in the invocation go straight to the retry queue with the remaining delay, and no request is made. The Retry-After is also stored on the delivery record (`notBefore`, counted from the response's arrival), so a fresh worker honours one longer than SQS's 900 s delay cap. A failed delivery never fails the router's SQS record, so one team's outage cannot redeliver or hold anyone else's alerts.

## Delivery guarantees

Lanes serialize within one container only, so ownership is durable (`state.ts` has the model). Every run of a delivery takes a lease on its `evt#` record, conditional on the record not being terminal, no live lease, and the record's chain step matching the run's (0 for the router, `seq` for a retry job). A run ends with one transition: done, dead, or one next-step job sent and then committed. Duplicate router records, duplicate job copies and concurrent invocations therefore make one request per step, attempts and terminal states are counted once, and dead letters carry a `letter_id` for the rare duplicate after a lost commit. A run records its dead letter on the delivery record before publishing it, so if the publication or the terminal write fails, the redelivered run publishes the same letter again and makes no new provider request. A job that arrives before its step commits fails its SQS record and is offered again.

Delivery is **at least once**. A provider can accept a request whose response, or whose completion write, is then lost; the record is redelivered and the request repeats. Webhooks carry a stable `x-dalmatian-event-id` header and payload `id` for receiver dedupe. Discord and Slack have no idempotency key, so a duplicate message is possible there. Discord posts store their receipt, so a retry after a successful post edits or reuses that message instead of posting again. A replacement for a deleted burst message stores the id it replaces with its receipt, so a retry can still point the burst at it.

Requests are bounded by the invocation: each run gets a deadline (remaining time less 3 s for the closing writes), each request's timeout and each inline 429 wait are cut to it, DNS lookups time out after 2 s, and a delivery starts only with 10 s left; later ones are deferred to the retry queue. A deferral is not an attempt; a delivery unfinished 6 hours after its first run is dead-lettered as expired.

## Ordering

Bursts carry a generation, and resolves compare `occurred_at` (`render.ts` has the table): a resolve closes the open burst only if the burst began no later than it occurred; an older resolve leaves a newer burst alone. A resolve is applied to the fold before any request, in one write with its delivery record: it closes the burst it covers and raises the monitor's resolved-at mark, which outlives later bursts. A firing that occurred no later than that mark is delivered as late whenever it arrives, during the resolve's requests or after a newer burst opened, and neither reopens nor joins a burst. Edits, message changes and closes are all conditional on the generation, so a delayed retry never touches a newer burst. Fold claims are written atomically with the delivery record, so a retry never counts itself twice.

## Untrusted input

Channel URLs are customer input and envelope text carries on-chain strings anyone can choose.

- **Destinations** (`sinks/destination.ts`). One policy at channel creation (`src/domain/requests.ts`, URL only), before every delivery (URL and every DNS answer), and at connect time: every delivery socket resolves through a guarded lookup that refuses an answer containing any blocked address and hands the socket only checked addresses, so a rebinding DNS answer is caught. Discord and Slack are bound to their providers' webhook hosts; generic webhooks may not reach loopback, private, link-local, CGNAT, multicast or reserved addresses. TLS still verifies the hostname. Redirects are refused.
- **Destination responses** never leave the sink: errors carry only allowlisted parts (status, Slack's documented error strings, Discord's numeric codes, runtime error names), and Discord receipts are parsed defensively. Retry jobs, dead letters, logs and alarms carry only those codes. A malformed envelope is logged by its validation errors, size and SHA-256, never its body.
- **Message text**. Discord text is markdown-escaped. Slack text is plain_text (and `mrkdwn: false`), entity-escaped, with unfurls off; Dalmatian's explorer link is the only link, in its own block. Webhook payloads are JSON string values; consumers must treat them as untrusted display data.

## Operations

Every alarm below posts to the ops SNS topic, which sends email and, with `ops_discord_enabled`, posts to a Discord channel (`infra/alarms.tf`). `LogOpsAlarm` writes a log line that `router-ops-alarm` counts, and an EMF metric.

| What stops                                                                                                      | Alarm                                                                          |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| The engine task is not running                                                                                  | `engine-not-running`                                                           |
| The engine runs but sees no new block for 5 minutes, or its status file stops being relayed                     | `engine-stalled`                                                               |
| The engine reports the network as not watching                                                                  | `engine-network-not-watching`                                                  |
| The compiler cannot use a stored monitor, so it is left out of the rules                                        | `monitors-excluded`                                                            |
| The engine refuses a monitor that apply accepted, so it is left out of the rules                                | `monitors-engine-rejected`                                                     |
| The engine matched an alert but could not hand it to the ingest                                                 | `alert-undelivered`                                                            |
| The ingest or the router fails, or alerts pile up between them                                                  | `ingest-errors`, `router-errors`, `delivery-backlog`, `delivery-dlq-not-empty` |
| A malformed envelope or retry job                                                                               | `router-ops-alarm`                                                             |
| Discord or Slack stays unreachable or refuses our message as malformed, or a channel secret cannot be decrypted | `delivery-gave-up`                                                             |

Not covered:

- **One team's own broken destination alarms nobody.** A deleted or revoked Discord or Slack webhook, or a customer's webhook server that fails, ends in a dead letter (an error log line and the dashboard's count) and, on a permanent refusal, a `health#` record. No ops alarm is deliberate, but the team is not told either: nothing reads `health#`, so `GET /status` does not show the channel as broken.
- **Alerts lost without a trace.** An engine restart during a notify script run writes no log line, and no synthetic alert is sent end to end to prove the whole path.
- **AWS itself.** Everything above runs in the same account and region as the service.

The dead-man code (`deadman.ts`) is not deployed: the engine sends no heartbeats, no entry is wired into the router and the sweep has no schedule. `engine-stalled` does its job from the status file the engine already writes, and treats missing data as a failure.

## Still to do

- Team status reading `health#` records, so customers see an unhealthy channel.
- A dead-letter destination. Until then dead letters are error log lines, kept 30 days, plus the `DeliveryDeadLettered` metric.
- **Egress controls** on the delivery Lambdas, the second layer under connect-time enforcement: no VPC route to private ranges or the instance metadata service, outbound 443 only. Until then, destination addresses are checked only when the connection is made (above).

## Webhook signatures

A webhook channel gets a signing key when it is created, shown once: in the API's `201`, and on the channel page. Every delivery then carries:

- `x-dalmatian-timestamp`: Unix seconds, when this delivery was sent;
- `x-dalmatian-signature`: `v1=` and the hex HMAC-SHA256 of `<timestamp>.<raw body>`, keyed with the whole key as text (`dwk_` included).

A receiver should check the signature over the raw bytes before parsing them, compare in constant time, refuse a timestamp more than 5 minutes off, and drop a body `id` it has already handled (delivery is at least once). Use the body's `id`, not the `x-dalmatian-event-id` header, which carries the same value but is not signed. `headers` below is Node's `req.headers`; for a Fetch `Headers` object, pass `Object.fromEntries(request.headers)`.

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function verify(key, headers, rawBody) {
  const timestamp = headers["x-dalmatian-timestamp"] ?? "";
  if (!(Math.abs(Date.now() / 1000 - Number(timestamp)) < 300)) return false;
  const want = Buffer.from(`v1=${createHmac("sha256", key).update(`${timestamp}.`).update(rawBody).digest("hex")}`);
  const got = Buffer.from(headers["x-dalmatian-signature"] ?? "");
  return got.length === want.length && timingSafeEqual(got, want);
}
```

The key is stored with the URL inside the channel's encrypted secret (`src/secrets/webhook-secret.ts`). To replace a key, add a second channel, point the monitors at it and delete the first. A channel created before signing holds no key and stays unsigned until it is replaced the same way.
